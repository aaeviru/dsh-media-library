import type { DatabaseSync } from 'node:sqlite';
import type { MetadataFetcher, ProviderLookupResult } from '../ingestion/metadata-fetcher.ts';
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
import { evaluatePerformerNamesReadOnly, previewTagNames } from '../performers/index.ts';
import { getMediaDetailInDatabase } from '../search/search-repository.ts';
import {
  normalizePerformerName,
  parseIsoYearMonth,
  type ApplyMediaBackfillInput,
  type ApplyMediaBackfillResult,
  type BackfillPerformerDecision,
  type BackfillRemoteMetadata,
  type BackfillSuggestedFields,
  type FetchBackfillMetadataResult,
  type MediaDetailItem,
  type NormalTagPreviewEntry,
  type PerformerAliasPolicy,
} from '../types.ts';
import {
  extractFc2CodeFromMedia,
  parseManualFc2Code,
  type ExtractedFc2Code,
} from './fc2-code.ts';

export interface BackfillMetadataProvider {
  lookupFc2(videoId: string): Promise<ProviderLookupResult>;
}

export function createFc2BackfillMetadataProvider(
  fetcher: MetadataFetcher,
): BackfillMetadataProvider {
  return {
    lookupFc2(videoId: string): Promise<ProviderLookupResult> {
      return fetcher.lookup(videoId);
    },
  };
}

export type PrepareBackfillLookupResult =
  | {
      readonly ready: true;
      readonly mediaId: string;
      readonly numericMediaId: number;
      readonly media: MediaDetailItem;
      readonly extracted: ExtractedFc2Code;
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

function parseNumericMediaId(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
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
  const numericMediaId = parseNumericMediaId(mediaId);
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
  let extracted: ExtractedFc2Code | null;
  if (trimmedOverride.length > 0) {
    extracted = parseManualFc2Code(trimmedOverride);
    if (!extracted) {
      return {
        ready: false,
        result: makeEmptyFetchError({
          category: 'no_code',
          reason: `Invalid FC2 catalog code override "${trimmedOverride}". Expected an FC2-PPV number (5–9 digits).`,
          media,
        }),
      };
    }
  } else {
    extracted = extractFc2CodeFromMedia({
      catalogNumber: media.catalogNumber,
      filename: media.filename,
      relativePath: media.relativePath,
      title: media.title,
    });
    if (!extracted) {
      return {
        ready: false,
        result: makeEmptyFetchError({
          category: 'no_code',
          reason: 'No FC2-PPV code found in catalog number, filename, relative path, or title.',
          media,
        }),
      };
    }
  }

  return {
    ready: true,
    mediaId: canonicalMediaId,
    numericMediaId,
    media,
    extracted,
  };
}

interface RecordedBackfillPreview {
  readonly revision: number;
  readonly actresses: readonly string[];
}

const lastPreviewByDb = new WeakMap<DatabaseSync, Map<string, RecordedBackfillPreview>>();

function recordDbBackfillPreview(
  db: DatabaseSync,
  mediaId: string,
  revision: number,
  actresses: readonly string[],
): void {
  let map = lastPreviewByDb.get(db);
  if (!map) {
    map = new Map();
    lastPreviewByDb.set(db, map);
  }
  map.set(mediaId, { revision, actresses: [...actresses] });
}

function getDbBackfillPreview(db: DatabaseSync, mediaId: string): RecordedBackfillPreview | undefined {
  return lastPreviewByDb.get(db)?.get(mediaId);
}

function clearDbBackfillPreview(db: DatabaseSync, mediaId: string): void {
  lastPreviewByDb.get(db)?.delete(mediaId);
}

export interface ApplyMediaBackfillOptions extends RunMutationOptions {
  readonly requiredActresses?: readonly string[] | undefined;
}

export function buildBackfillDraftFromMetadata(
  db: DatabaseSync,
  mediaId: string,
  lookup: ProviderLookupResult,
  resolvedCode: string,
  expectedRevision?: number | undefined,
): FetchBackfillMetadataResult {
  const numericMediaId = parseNumericMediaId(mediaId);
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

  const actressNormSet = new Set(
    meta.actresses.map((name) => normalizePerformerName(name)).filter((norm) => norm.length > 0),
  );
  const filteredCandidates = meta.candidateTags.filter((raw) => {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed) return false;
    return !actressNormSet.has(normalizePerformerName(trimmed));
  });

  const rawPreviews = previewTagNames(db, filteredCandidates);
  const existingTagIds = new Set(media.tags.map((t) => t.id));
  const existingTagNorms = new Set(
    media.tags.map((t) => normalizeLabel(t.name)).filter((norm) => norm.length > 0),
  );

  const seenMatchedTagIds = new Set<number>();
  const seenRawNorms = new Set<string>();
  const candidateTagPreviews: NormalTagPreviewEntry[] = [];

  for (const entry of rawPreviews) {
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

  recordDbBackfillPreview(db, media.mediaId, media.revision, remote.actresses);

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

      const numericMediaId = parseNumericMediaId(input.mediaId);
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
      const upsertPerformerAliasStmt = env.db.prepare(
        `INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', ?, ?)
         ON CONFLICT(normalized_name, tag_id) DO UPDATE SET
           raw_alias = excluded.raw_alias,
           policy = excluded.policy,
           updated_at = excluded.updated_at`,
      );
      const selectTagByNormStmt = env.db.prepare(
        'SELECT id, kind, archived_at FROM tags WHERE normalized_name = ? LIMIT 1',
      );
      const selectActiveTagByNormStmt = env.db.prepare(
        'SELECT id, name FROM tags WHERE normalized_name = ? AND archived_at IS NULL LIMIT 1',
      );
      const selectActiveAliasTagStmt = env.db.prepare(
        `SELECT tg.id, tg.name
         FROM tag_aliases ta
         JOIN tags tg ON tg.id = ta.tag_id
         WHERE ta.normalized_alias = ? AND tg.archived_at IS NULL
         ORDER BY tg.id ASC
         LIMIT 1`,
      );
      const selectArchivedTagByNormStmt = env.db.prepare(
        'SELECT id, name FROM tags WHERE normalized_name = ? AND archived_at IS NOT NULL LIMIT 1',
      );
      const insertPerformerTagStmt = env.db.prepare(
        `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
         VALUES (?, ?, 'performer', ?, ?, 1)`,
      );
      const insertCustomTagStmt = env.db.prepare(
        `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
         VALUES (?, ?, 'custom', ?, ?, 1)`,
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
            upsertPerformerAliasStmt.run(entry.normalizedName, entry.rawName, tag.id, policy, env.now, env.now);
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

        const tagName = cleanLabel(d.newTagName ?? entry.rawName, 'Performer tag name');
        const tagNorm = normalizeLabel(tagName);
        const existingTag = selectTagByNormStmt.get(tagNorm) as
          | { id: number; kind: string; archived_at: string | null }
          | undefined;

        let resolvedTagId: number;
        let created = false;
        if (existingTag) {
          if (existingTag.archived_at !== null) {
            abort(
              'TAG_NAME_CONFLICT',
              `Tag "${tagName}" exists as an archived tag; restore or bind another tag.`,
            );
          }
          if (existingTag.kind !== 'performer') {
            abort(
              'TAG_NAME_CONFLICT',
              `Tag "${tagName}" already exists with kind "${existingTag.kind}"; choose "Bind Existing" instead of creating a new performer tag.`,
            );
          }
          resolvedTagId = Number(existingTag.id);
        } else {
          const insTag = insertPerformerTagStmt.run(tagName, tagNorm, env.now, env.now);
          resolvedTagId = Number(insTag.lastInsertRowid);
          createdTagIds.push(resolvedTagId);
          created = true;
        }

        const policy: PerformerAliasPolicy = d.rulePolicy === 'always_ask' ? 'always_ask' : 'auto';
        if (d.rememberRule) {
          upsertPerformerAliasStmt.run(
            entry.normalizedName,
            entry.rawName,
            resolvedTagId,
            policy,
            env.now,
            env.now,
          );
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
        const tagNorm = normalizeLabel(tagName);
        let resolvedTagId: number | null = null;

        const direct = selectActiveTagByNormStmt.get(tagNorm) as { id: number; name: string } | undefined;
        if (direct) {
          resolvedTagId = Number(direct.id);
        } else {
          const viaAlias = selectActiveAliasTagStmt.get(tagNorm) as { id: number; name: string } | undefined;
          if (viaAlias) {
            resolvedTagId = Number(viaAlias.id);
          } else {
            const archived = selectArchivedTagByNormStmt.get(tagNorm) as
              | { id: number; name: string }
              | undefined;
            if (archived) {
              abort('TAG_ARCHIVED', `Tag "${tagName}" is archived; restore it or choose another tag.`);
            }
            const insTag = insertCustomTagStmt.run(tagName, tagNorm, env.now, env.now);
            resolvedTagId = Number(insTag.lastInsertRowid);
            createdTagIds.push(resolvedTagId);
          }
        }

        const ins = insertManualTagStmt.run(numericMediaId, resolvedTagId, env.now);
        if (Number(ins.changes) > 0) addedTagIds.push(resolvedTagId);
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
