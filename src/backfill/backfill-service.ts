import type { DatabaseSync } from 'node:sqlite';
import {
  extractBackfillRouteFromMedia,
  parseIsoYearMonth,
  parseManualFc2Code,
  resolveMetadataLookupRoute,
  type MetadataLookupRoute,
} from '../domain/catalog-codes.ts';
import {
  applyMetadataTagRules,
  isTagBlacklisted,
  type MetadataTagRules,
} from '../domain/metadata-tag-rules.ts';
import { normalizePerformerName, parsePositiveMediaId } from '../domain/normalize.ts';
import type { MetadataFetcher, ProviderLookupResult } from '../ingestion/metadata-fetcher.ts';
import { resolveStructuredWriterKind } from '../ingestion/providers/shared.ts';
import { VALID_TAG_KINDS } from '../mutations/tag-groups.ts';
import {
  abort,
  assertNotArchived,
  cleanLabel,
  isPositiveInteger,
  MAX_BATCH_TAGS,
  normalizeLabel,
  requireTag,
  runMutation,
  type RunMutationOptions,
} from '../mutations/transaction.ts';
import {
  resolveOrCreateCustomTag,
  resolveOrCreatePerformerTag,
  upsertPerformerAliasRow,
} from '../mutations/tag-write-helpers.ts';
import { evaluatePerformerNamesReadOnly, previewTagNames } from '../performers/index.ts';
import { getMediaDetailInDatabase } from '../search/search-repository.ts';
import type {
  ApplyMediaBackfillInput,
  ApplyMediaBackfillResult,
  BackfillPerformerDecision,
  BackfillRemoteMetadata,
  BackfillSuggestedFields,
  FetchBackfillMetadataResult,
  MediaDetailItem,
  NormalTagPreviewEntry,
  PerformerAliasPolicy,
  TagKind,
} from '../types.ts';

export type BackfillLookupTarget =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'fc2_video_id'; readonly videoId: string };

export interface BackfillMetadataProvider {
  lookup(target: BackfillLookupTarget): Promise<ProviderLookupResult>;
}

export function createBackfillMetadataProvider(
  fetcher: MetadataFetcher,
): BackfillMetadataProvider {
  return {
    lookup(target: BackfillLookupTarget): Promise<ProviderLookupResult> {
      if (target.kind === 'fc2_video_id') {
        return fetcher.lookup(target.videoId);
      }
      return fetcher.lookupByText(target.text);
    },
  };
}

export type PrepareBackfillLookupResult =
  | {
      readonly ready: true;
      readonly mediaId: string;
      readonly numericMediaId: number;
      readonly media: MediaDetailItem;
      readonly route: MetadataLookupRoute;
      readonly lookupTarget: BackfillLookupTarget;
      readonly resolvedCode: string;
    }
  | {
      readonly ready: false;
      readonly result: FetchBackfillMetadataResult;
    };

function emptyPerformers() {
  return { autoMatched: [], pending: [] } as const;
}

function makeEmptyFetchError(params: {
  readonly code?: FetchBackfillMetadataResult['code'];
  readonly category: FetchBackfillMetadataResult['category'];
  readonly reason: string;
  readonly sourceUrl?: string;
  readonly resolvedCode?: string | null;
  readonly media?: MediaDetailItem | null;
}): FetchBackfillMetadataResult {
  return {
    ok: false,
    ...(params.code !== undefined ? { code: params.code } : {}),
    category: params.category,
    reason: params.reason,
    provider: null,
    sourceUrl: params.sourceUrl ?? '',
    resolvedCode: params.resolvedCode ?? null,
    media: params.media ?? null,
    remote: null,
    suggested: null,
    candidateTagPreviews: [],
    performers: emptyPerformers(),
  };
}

function hasMediaFilesTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'media_files'")
    .get();
  return row !== undefined;
}

export function prepareBackfillLookup(
  db: DatabaseSync,
  mediaId: unknown,
  catalogCodeOverride?: unknown,
): PrepareBackfillLookupResult {
  const numericMediaId = parsePositiveMediaId(mediaId);
  if (numericMediaId === null) {
    return {
      ready: false,
      result: makeEmptyFetchError({
        code: 'INVALID_INPUT',
        category: 'client_error',
        reason: 'Invalid mediaId: expected a positive numeric media identifier.',
      }),
    };
  }

  if (catalogCodeOverride !== undefined && typeof catalogCodeOverride !== 'string') {
    return {
      ready: false,
      result: makeEmptyFetchError({
        code: 'INVALID_INPUT',
        category: 'client_error',
        reason: 'catalogCodeOverride must be a string when provided.',
      }),
    };
  }

  const canonicalMediaId = String(numericMediaId);
  const media = hasMediaFilesTable(db) ? getMediaDetailInDatabase(db, canonicalMediaId) : null;
  if (!media) {
    return {
      ready: false,
      result: makeEmptyFetchError({
        code: 'MEDIA_NOT_FOUND',
        category: 'client_error',
        reason: `Media #${canonicalMediaId} was not found.`,
      }),
    };
  }

  const trimmedOverride = typeof catalogCodeOverride === 'string' ? catalogCodeOverride.trim() : '';
  let route: MetadataLookupRoute | null;
  let lookupTarget: BackfillLookupTarget;
  if (trimmedOverride.length > 0) {
    const directRoute = resolveMetadataLookupRoute(trimmedOverride);
    if (directRoute) {
      route = directRoute;
      lookupTarget = { kind: 'text', text: directRoute.parsed.code };
    } else {
      const manualFc2 = parseManualFc2Code(trimmedOverride);
      if (!manualFc2) {
        return {
          ready: false,
          result: makeEmptyFetchError({
            category: 'no_code',
            reason: `Invalid catalog code override "${trimmedOverride}". Expected an FC2-PPV number (5-9 digits) or a standard product code (e.g. ABP-576).`,
            media,
          }),
        };
      }
      route = { kind: 'fc2', parsed: manualFc2 };
      lookupTarget = { kind: 'fc2_video_id', videoId: manualFc2.videoId };
    }
  } else {
    route = extractBackfillRouteFromMedia(media);
    if (!route) {
      return {
        ready: false,
        result: makeEmptyFetchError({
          category: 'no_code',
          reason:
            'No supported FC2-PPV or standard product code found in catalog number, filename, relative path, or title.',
          media,
        }),
      };
    }
    lookupTarget = { kind: 'text', text: route.parsed.code };
  }

  return {
    ready: true,
    mediaId: canonicalMediaId,
    numericMediaId,
    media,
    route,
    lookupTarget,
    resolvedCode: route.parsed.code,
  };
}

interface RecordedBackfillPreview {
  readonly revision: number;
  readonly actresses: readonly string[];
  readonly writerTagKinds: Readonly<Record<string, 'seller' | 'studio'>>;
}

const lastPreviewByDb = new WeakMap<DatabaseSync, Map<string, RecordedBackfillPreview>>();

function recordDbBackfillPreview(
  db: DatabaseSync,
  mediaId: string,
  revision: number,
  actresses: readonly string[],
  writerTagKinds: Readonly<Record<string, 'seller' | 'studio'>>,
): void {
  let map = lastPreviewByDb.get(db);
  if (!map) {
    map = new Map();
    lastPreviewByDb.set(db, map);
  }
  map.set(mediaId, { revision, actresses: [...actresses], writerTagKinds: { ...writerTagKinds } });
}

function getDbBackfillPreview(db: DatabaseSync, mediaId: string): RecordedBackfillPreview | undefined {
  return lastPreviewByDb.get(db)?.get(mediaId);
}

function clearDbBackfillPreview(db: DatabaseSync, mediaId: string): void {
  lastPreviewByDb.get(db)?.delete(mediaId);
}

export interface ApplyMediaBackfillOptions extends RunMutationOptions {
  readonly requiredActresses?: readonly string[] | undefined;
  readonly writerTagKinds?: Readonly<Record<string, 'seller' | 'studio'>> | undefined;
}

export function buildBackfillDraftFromMetadata(
  db: DatabaseSync,
  mediaId: string,
  lookup: ProviderLookupResult,
  resolvedCode: string,
  expectedRevision?: number | undefined,
  tagRules?: MetadataTagRules,
): FetchBackfillMetadataResult {
  const numericMediaId = parsePositiveMediaId(mediaId);
  const media =
    numericMediaId !== null && hasMediaFilesTable(db)
      ? getMediaDetailInDatabase(db, String(numericMediaId))
      : null;
  if (!media) {
    return makeEmptyFetchError({
      code: 'MEDIA_NOT_FOUND',
      category: 'client_error',
      reason: `Media #${mediaId} was not found.`,
      sourceUrl: lookup.sourceUrl,
      resolvedCode,
    });
  }

  if (expectedRevision !== undefined && media.revision !== expectedRevision) {
    return makeEmptyFetchError({
      code: 'REVISION_CONFLICT',
      category: 'client_error',
      reason: `Media #${media.mediaId} changed while fetching remote metadata (expected revision ${expectedRevision}, current ${media.revision}); retry fetch.`,
      sourceUrl: lookup.sourceUrl,
      resolvedCode,
      media,
    });
  }

  if (!lookup.metadata) {
    return makeEmptyFetchError({
      category: lookup.category,
      reason: lookup.reason,
      sourceUrl: lookup.sourceUrl,
      resolvedCode,
      media,
    });
  }

  const meta = lookup.metadata;
  const remoteTitle = meta.title.trim() || null;
  const remoteWriter = meta.writer.trim() || null;
  const remoteDate = meta.mediaDate?.trim() || null;

  const remote: BackfillRemoteMetadata = {
    title: remoteTitle,
    writer: remoteWriter,
    mediaDate: remoteDate,
    actresses: [...meta.actresses],
    candidateTags: [...meta.candidateTags],
  };

  const appliedTagRules = applyMetadataTagRules(meta.candidateTags, meta.provider, tagRules);
  const actressNormSet = new Set(
    meta.actresses.map((name) => normalizePerformerName(name)).filter((norm) => norm.length > 0),
  );
  const filteredRemoteCandidates = appliedTagRules.filteredRemoteTags.filter((raw) => {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    return !actressNormSet.has(normalizePerformerName(trimmed));
  });

  const remotePreviews = previewTagNames(db, filteredRemoteCandidates);
  const defaultPreviews = previewTagNames(db, appliedTagRules.defaultTags);
  const existingTagIds = new Set(media.tags.map((t) => t.id));
  const existingTagNorms = new Set(
    media.tags.map((t) => normalizeLabel(t.name)).filter((norm) => norm.length > 0),
  );

  const seenMatchedTagIds = new Set<number>();
  const seenRawNorms = new Set<string>();
  const candidateTagPreviews: NormalTagPreviewEntry[] = [];

  const writerKind = resolveStructuredWriterKind(meta.provider);
  const writerNorm =
    writerKind && remoteWriter && !isTagBlacklisted(remoteWriter, tagRules)
      ? normalizeLabel(remoteWriter)
      : '';
  const writerTagKinds: Record<string, 'seller' | 'studio'> = {};
  if (writerKind && writerNorm) {
    writerTagKinds[writerNorm] = writerKind;
  }

  for (const entry of remotePreviews) {
    const rawNorm = normalizeLabel(entry.rawName);
    if (!rawNorm) continue;
    if (entry.matchedTagName !== null && isTagBlacklisted(entry.matchedTagName, tagRules)) continue;
    if (entry.matchedTagId !== null && existingTagIds.has(entry.matchedTagId)) continue;
    if (existingTagNorms.has(rawNorm)) continue;
    if (entry.matchedTagId !== null && seenMatchedTagIds.has(entry.matchedTagId)) continue;
    if (seenRawNorms.has(rawNorm)) continue;

    if (entry.matchedTagId !== null) {
      seenMatchedTagIds.add(entry.matchedTagId);
    }
    seenRawNorms.add(rawNorm);
    const enrichedEntry: NormalTagPreviewEntry =
      entry.matchedVia === 'new' && writerKind && rawNorm === writerNorm
        ? { ...entry, kind: writerKind }
        : entry;
    candidateTagPreviews.push(enrichedEntry);
  }

  for (const entry of defaultPreviews) {
    const rawNorm = normalizeLabel(entry.rawName);
    if (!rawNorm) continue;
    if (entry.matchedTagId !== null && existingTagIds.has(entry.matchedTagId)) continue;
    if (existingTagNorms.has(rawNorm)) continue;
    if (entry.matchedTagId !== null && seenMatchedTagIds.has(entry.matchedTagId)) continue;
    if (seenRawNorms.has(rawNorm)) continue;

    if (entry.matchedTagId !== null) {
      seenMatchedTagIds.add(entry.matchedTagId);
    }
    seenRawNorms.add(rawNorm);
    candidateTagPreviews.push(entry);
  }

  const performers = evaluatePerformerNamesReadOnly(db, meta.actresses, { mediaId: media.id });

  const suggested: BackfillSuggestedFields = {
    title: media.title?.trim() ? media.title : remoteTitle,
    catalogNumber: media.catalogNumber?.trim() ? media.catalogNumber : resolvedCode,
    mediaDate: media.mediaDate?.trim() ? media.mediaDate : remoteDate,
  };

  recordDbBackfillPreview(db, media.mediaId, media.revision, remote.actresses, writerTagKinds);

  return {
    ok: true,
    category: 'ok',
    reason: '',
    provider: meta.provider,
    sourceUrl: lookup.sourceUrl || meta.sourceUrl,
    resolvedCode,
    media,
    remote,
    suggested,
    candidateTagPreviews,
    performers,
  };
}

function normalizeOptionalField(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseAddTagIds(raw: unknown): number[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) abort('INVALID_INPUT', 'addTagIds must be an array.');
  if (raw.length > MAX_BATCH_TAGS) {
    abort('INVALID_INPUT', `addTagIds has more than ${MAX_BATCH_TAGS} entries.`);
  }
  const ids: number[] = [];
  for (const id of raw) {
    if (!isPositiveInteger(id)) {
      abort('INVALID_INPUT', `addTagIds contains an invalid tag id: ${String(id)}`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function parseAddTagNames(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) abort('INVALID_INPUT', 'addTagNames must be an array.');
  if (raw.length > MAX_BATCH_TAGS) {
    abort('INVALID_INPUT', `addTagNames has more than ${MAX_BATCH_TAGS} entries.`);
  }
  const names: string[] = [];
  for (const entry of raw) {
    names.push(cleanLabel(entry, 'Tag name'));
  }
  return names;
}

interface ValidatedPerformerDecision {
  readonly rawName: string;
  readonly normalizedName: string;
  readonly decision: BackfillPerformerDecision;
}

function parsePerformerDecisions(raw: unknown): ValidatedPerformerDecision[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) abort('INVALID_INPUT', 'performerDecisions must be an array.');
  if (raw.length > MAX_BATCH_TAGS) {
    abort('INVALID_INPUT', `performerDecisions has more than ${MAX_BATCH_TAGS} entries.`);
  }

  const seenNorms = new Set<string>();
  const out: ValidatedPerformerDecision[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      abort('INVALID_INPUT', 'Each performerDecision must be an object.');
    }
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.rawName !== 'string') {
      abort('INVALID_INPUT', 'Performer decision rawName must be a string.');
    }
    const trimmed = candidate.rawName.trim();
    const norm = normalizePerformerName(trimmed);
    if (!norm) {
      abort('INVALID_INPUT', 'Performer decision rawName cannot be empty.');
    }
    if (seenNorms.has(norm)) {
      abort('INVALID_INPUT', `Duplicate performer decision for "${trimmed}".`);
    }
    seenNorms.add(norm);

    const mode = candidate.mode;
    if (mode === 'skip') {
      out.push({ rawName: trimmed, normalizedName: norm, decision: { rawName: trimmed, mode: 'skip' } });
      continue;
    }
    if (mode === 'auto') {
      if (!isPositiveInteger(candidate.tagId)) {
        abort('INVALID_INPUT', `Performer decision "${trimmed}" (auto) requires a positive integer tagId.`);
      }
      out.push({
        rawName: trimmed,
        normalizedName: norm,
        decision: { rawName: trimmed, mode: 'auto', tagId: candidate.tagId },
      });
      continue;
    }
    if (mode === 'bind_existing') {
      if (!isPositiveInteger(candidate.tagId)) {
        abort('INVALID_INPUT', `Performer decision "${trimmed}" (bind_existing) requires a positive integer tagId.`);
      }
      if (
        candidate.rulePolicy !== undefined &&
        candidate.rulePolicy !== 'auto' &&
        candidate.rulePolicy !== 'always_ask'
      ) {
        abort('INVALID_INPUT', `Invalid rulePolicy "${String(candidate.rulePolicy)}" for performer "${trimmed}".`);
      }
      out.push({
        rawName: trimmed,
        normalizedName: norm,
        decision: {
          rawName: trimmed,
          mode: 'bind_existing',
          tagId: candidate.tagId,
          rememberRule: Boolean(candidate.rememberRule),
          rulePolicy: candidate.rulePolicy as PerformerAliasPolicy | undefined,
        },
      });
      continue;
    }
    if (mode === 'create_performer_tag') {
      if (candidate.newTagName !== undefined) {
        cleanLabel(candidate.newTagName, 'Performer tag name');
      }
      if (
        candidate.rulePolicy !== undefined &&
        candidate.rulePolicy !== 'auto' &&
        candidate.rulePolicy !== 'always_ask'
      ) {
        abort('INVALID_INPUT', `Invalid rulePolicy "${String(candidate.rulePolicy)}" for performer "${trimmed}".`);
      }
      out.push({
        rawName: trimmed,
        normalizedName: norm,
        decision: {
          rawName: trimmed,
          mode: 'create_performer_tag',
          newTagName: typeof candidate.newTagName === 'string' ? candidate.newTagName : undefined,
          rememberRule: Boolean(candidate.rememberRule),
          rulePolicy: candidate.rulePolicy as PerformerAliasPolicy | undefined,
        },
      });
      continue;
    }
    abort('INVALID_INPUT', `Unsupported performer decision mode "${String(mode)}".`);
  }

  return out;
}

export function applyMediaBackfill(
  db: DatabaseSync,
  input: ApplyMediaBackfillInput,
  options?: ApplyMediaBackfillOptions,
): ApplyMediaBackfillResult {
  const outcome = runMutation(
    db,
    'media.backfill',
    (env) => {
      if (!input || typeof input !== 'object') {
        abort('INVALID_INPUT', 'Backfill input must be an object.');
      }

      const numericMediaId = parsePositiveMediaId(input.mediaId);
      if (numericMediaId === null) {
        abort('INVALID_INPUT', `Invalid mediaId: ${String(input.mediaId)}`);
      }
      if (
        typeof input.expectedRevision !== 'number' ||
        !Number.isSafeInteger(input.expectedRevision) ||
        input.expectedRevision < 0
      ) {
        abort('INVALID_INPUT', 'expectedRevision must be a non-negative integer.');
      }

      const mediaRow = env.db
        .prepare(
          `SELECT id, title, catalog_number, catalog_source, media_date, date_source, revision
           FROM media_files
           WHERE id = ?`,
        )
        .get(numericMediaId) as
        | {
            id: number;
            title: string | null;
            catalog_number: string | null;
            catalog_source: string | null;
            media_date: string | null;
            date_source: string | null;
            revision: number;
          }
        | undefined;

      if (!mediaRow) {
        abort('MEDIA_NOT_FOUND', `Media #${numericMediaId} does not exist.`);
      }
      if (Number(mediaRow.revision) !== input.expectedRevision) {
        abort(
          'REVISION_CONFLICT',
          `Media #${numericMediaId} changed (expected revision ${input.expectedRevision}, current ${mediaRow.revision}); reload and retry.`,
        );
      }

      if (input.title !== undefined && input.title !== null && typeof input.title !== 'string') {
        abort('INVALID_INPUT', 'title must be a string or null.');
      }
      if (
        input.catalogNumber !== undefined &&
        input.catalogNumber !== null &&
        typeof input.catalogNumber !== 'string'
      ) {
        abort('INVALID_INPUT', 'catalogNumber must be a string or null.');
      }
      if (input.mediaDate !== undefined && input.mediaDate !== null && typeof input.mediaDate !== 'string') {
        abort('INVALID_INPUT', 'mediaDate must be a string or null.');
      }
      if (typeof input.mediaDate === 'string') {
        const trimmedDate = input.mediaDate.trim();
        if (trimmedDate.length > 0 && !parseIsoYearMonth(trimmedDate)) {
          abort('INVALID_INPUT', `Invalid mediaDate "${input.mediaDate}": expected calendar ISO YYYY-MM-DD.`);
        }
      }

      const addTagIds = parseAddTagIds(input.addTagIds);
      const addTagNames = parseAddTagNames(input.addTagNames);
      const tagKindByNorm = new Map<string, TagKind>();
      const recordedPreview = getDbBackfillPreview(env.db, String(numericMediaId));
      const recordedWriterKinds =
        options?.writerTagKinds ??
        (recordedPreview && recordedPreview.revision === input.expectedRevision
          ? recordedPreview.writerTagKinds
          : undefined);
      if (recordedWriterKinds) {
        for (const [norm, kind] of Object.entries(recordedWriterKinds)) {
          tagKindByNorm.set(norm, kind);
        }
      }
      if (input.addTagKinds !== undefined) {
        if (!Array.isArray(input.addTagKinds)) {
          abort('INVALID_INPUT', 'addTagKinds must be an array when provided.');
        }
        for (const hint of input.addTagKinds) {
          if (!hint || typeof hint !== 'object' || typeof hint.name !== 'string' || typeof hint.kind !== 'string') {
            abort('INVALID_INPUT', 'Each addTagKinds entry must have string name and kind.');
          }
          if (!VALID_TAG_KINDS.has(hint.kind as TagKind)) {
            abort('INVALID_INPUT', `Invalid tag kind "${String(hint.kind)}" in addTagKinds.`);
          }
          const norm = normalizeLabel(hint.name);
          if (norm) tagKindByNorm.set(norm, hint.kind as TagKind);
        }
      }
      const performerDecisions = parsePerformerDecisions(input.performerDecisions);

      const dbPreview = getDbBackfillPreview(env.db, String(numericMediaId));
      const effectiveRequiredActresses =
        options?.requiredActresses ??
        (dbPreview && dbPreview.revision === input.expectedRevision ? dbPreview.actresses : undefined);
      if (effectiveRequiredActresses && effectiveRequiredActresses.length > 0) {
        const decidedNorms = new Set(performerDecisions.map((entry) => entry.normalizedName));
        const missingPerformers: string[] = [];
        const seenRequired = new Set<string>();
        for (const rawActress of effectiveRequiredActresses) {
          const trimmed = rawActress.trim();
          const norm = normalizePerformerName(trimmed);
          if (!norm || seenRequired.has(norm)) continue;
          seenRequired.add(norm);
          if (!decidedNorms.has(norm)) {
            missingPerformers.push(trimmed);
          }
        }
        if (missingPerformers.length > 0) {
          abort(
            'INVALID_INPUT',
            `Unresolved performer(s) require explicit decision before applying backfill: ${missingPerformers.join(', ')}.`,
          );
        }
      }

      const provider =
        typeof input.provider === 'string' && input.provider.trim().length > 0 ? input.provider.trim() : null;
      const sourceUrl =
        typeof input.sourceUrl === 'string' && input.sourceUrl.trim().length > 0 ? input.sourceUrl.trim() : null;

      // Re-verify every `auto` performer decision against current committed DB rules before writing.
      for (const entry of performerDecisions) {
        if (entry.decision.mode !== 'auto') continue;
        const expectedTagId = entry.decision.tagId;
        const verified = evaluatePerformerNamesReadOnly(env.db, [entry.rawName]);
        const matched = verified.autoMatched.find((m) => m.tagId === expectedTagId);
        if (!matched) {
          abort(
            'REVISION_CONFLICT',
            `Performer "${entry.rawName}" no longer uniquely auto-matches tag #${expectedTagId}; reload preview and retry.`,
          );
        }
      }

      const insertPerformerRuleTagStmt = env.db.prepare(
        `INSERT OR IGNORE INTO media_tags (media_id, tag_id, source, confidence, created_at)
         VALUES (?, ?, 'performer-rule', 1.0, ?)`,
      );
      const insertManualTagStmt = env.db.prepare(
        `INSERT OR IGNORE INTO media_tags (media_id, tag_id, source, confidence, created_at)
         VALUES (?, ?, 'manual', NULL, ?)`,
      );

      const addedTagIds: number[] = [];
      const createdTagIds: number[] = [];
      let rememberedAliases = 0;
      const auditPerformerDecisions: Array<Record<string, unknown>> = [];

      for (const entry of performerDecisions) {
        const d = entry.decision;
        if (d.mode === 'skip') {
          auditPerformerDecisions.push({
            rawName: entry.rawName,
            normalizedName: entry.normalizedName,
            mode: 'skip',
          });
          continue;
        }

        if (d.mode === 'auto') {
          const ins = insertPerformerRuleTagStmt.run(numericMediaId, d.tagId, env.now);
          if (Number(ins.changes) > 0) addedTagIds.push(d.tagId);
          auditPerformerDecisions.push({
            rawName: entry.rawName,
            normalizedName: entry.normalizedName,
            mode: 'auto',
            tagId: d.tagId,
            source: 'performer-rule',
          });
          continue;
        }

        if (d.mode === 'bind_existing') {
          const tag = requireTag(env.db, d.tagId);
          assertNotArchived(tag);
          const policy: PerformerAliasPolicy = d.rulePolicy === 'always_ask' ? 'always_ask' : 'auto';
          if (d.rememberRule) {
            upsertPerformerAliasRow(env, {
              normalizedName: entry.normalizedName,
              rawAlias: entry.rawName,
              tagId: tag.id,
              policy,
            });
            rememberedAliases += 1;
          }
          const ins = insertManualTagStmt.run(numericMediaId, tag.id, env.now);
          if (Number(ins.changes) > 0) addedTagIds.push(tag.id);
          auditPerformerDecisions.push({
            rawName: entry.rawName,
            normalizedName: entry.normalizedName,
            mode: 'bind_existing',
            tagId: tag.id,
            rememberRule: Boolean(d.rememberRule),
            rulePolicy: d.rememberRule ? policy : null,
            source: 'manual',
          });
          continue;
        }

        const resolved = resolveOrCreatePerformerTag(env, d.newTagName ?? entry.rawName, {
          requirePerformerKind: true,
          strictLabel: true,
        });
        const resolvedTagId = resolved.tagId;
        const tagName = resolved.tagName;
        const created = resolved.created;
        if (created) {
          createdTagIds.push(resolvedTagId);
        }

        const policy: PerformerAliasPolicy = d.rulePolicy === 'always_ask' ? 'always_ask' : 'auto';
        if (d.rememberRule) {
          upsertPerformerAliasRow(env, {
            normalizedName: entry.normalizedName,
            rawAlias: entry.rawName,
            tagId: resolvedTagId,
            policy,
          });
          rememberedAliases += 1;
        }

        const ins = insertManualTagStmt.run(numericMediaId, resolvedTagId, env.now);
        if (Number(ins.changes) > 0) addedTagIds.push(resolvedTagId);
        auditPerformerDecisions.push({
          rawName: entry.rawName,
          normalizedName: entry.normalizedName,
          mode: 'create_performer_tag',
          tagId: resolvedTagId,
          tagName,
          created,
          rememberRule: Boolean(d.rememberRule),
          rulePolicy: d.rememberRule ? policy : null,
          source: 'manual',
        });
      }
      for (const tagId of addTagIds) {
        const tag = requireTag(env.db, tagId);
        assertNotArchived(tag);
        const ins = insertManualTagStmt.run(numericMediaId, tag.id, env.now);
        if (Number(ins.changes) > 0) addedTagIds.push(tag.id);
      }
      for (const tagName of addTagNames) {
        const hinted = tagKindByNorm.get(normalizeLabel(tagName));
        const createKind: TagKind = hinted === 'seller' || hinted === 'studio' ? hinted : 'custom';
        const resolved = resolveOrCreateCustomTag(env, tagName, { strictLabel: true, createKind });
        if (resolved.created) {
          createdTagIds.push(resolved.tagId);
        }
        const ins = insertManualTagStmt.run(numericMediaId, resolved.tagId, env.now);
        if (Number(ins.changes) > 0) addedTagIds.push(resolved.tagId);
      }
      const setClauses: string[] = ['revision = revision + 1'];
      const setParams: Array<string | number | null> = [];
      const updatedFields: Record<string, { readonly from: string | null; readonly to: string | null }> = {};

      if (input.title !== undefined) {
        const nextTitle = normalizeOptionalField(input.title);
        const currentTitle = normalizeOptionalField(mediaRow.title);
        if (nextTitle !== currentTitle) {
          setClauses.push('title = ?');
          setParams.push(nextTitle);
          updatedFields.title = { from: mediaRow.title, to: nextTitle };
        }
      }

      if (input.catalogNumber !== undefined) {
        const nextCatalog = normalizeOptionalField(input.catalogNumber);
        const currentCatalog = normalizeOptionalField(mediaRow.catalog_number);
        if (nextCatalog !== currentCatalog) {
          setClauses.push('catalog_number = ?', 'catalog_source = ?');
          setParams.push(nextCatalog, nextCatalog !== null ? 'manual' : null);
          updatedFields.catalogNumber = { from: mediaRow.catalog_number, to: nextCatalog };
        }
      }

      if (input.mediaDate !== undefined) {
        const nextDate = normalizeOptionalField(input.mediaDate);
        const currentDate = normalizeOptionalField(mediaRow.media_date);
        if (nextDate !== currentDate) {
          setClauses.push('media_date = ?', 'date_source = ?');
          setParams.push(nextDate, nextDate !== null ? 'manual' : null);
          updatedFields.mediaDate = { from: mediaRow.media_date, to: nextDate };
        }
      }

      env.db
        .prepare(`UPDATE media_files SET ${setClauses.join(', ')} WHERE id = ?`)
        .run(...setParams, numericMediaId);

      const updatedRevRow = env.db
        .prepare('SELECT revision FROM media_files WHERE id = ?')
        .get(numericMediaId) as { revision: number };
      const revision = Number(updatedRevRow.revision);

      return {
        payload: {
          mediaId: String(numericMediaId),
          provider,
          sourceUrl,
          updatedFields,
          addedTagIds,
          createdTagIds,
          performerDecisions: auditPerformerDecisions,
          rememberedAliases,
        },
        result: {
          mediaId: String(numericMediaId),
          revision,
          addedTagCount: addedTagIds.length,
          createdTagIds,
          rememberedAliases,
        },
      };
    },
    options,
  );

  if (!outcome.ok) {
    return outcome;
  }

  clearDbBackfillPreview(db, outcome.mediaId);
  const media = getMediaDetailInDatabase(db, outcome.mediaId)!;
  return {
    ok: true,
    mutationId: outcome.mutationId,
    mediaId: outcome.mediaId,
    revision: outcome.revision,
    addedTagCount: outcome.addedTagCount,
    createdTagIds: outcome.createdTagIds,
    rememberedAliases: outcome.rememberedAliases,
    media,
  };
}
