import { extractBackfillRouteFromMedia } from '../domain/catalog-codes.ts';
import { normalizePerformerName, normalizeTagName } from '../domain/normalize.ts';
import type {
  ApplyMediaBackfillInput,
  BackfillPerformerDecision,
  FetchBackfillMetadataResult,
  MediaSearchItem,
  MediaTagChip,
  NormalTagPreviewEntry,
  PerformerAliasPolicy,
  PerformerCandidateTag,
  PerformerReviewReason,
  TagNameKindHint,
} from '../types.ts';
import { buildResolvedTagPreviewMap } from './tag-draft-preview.ts';

export interface BackfillPerformerOriginMeta {
  readonly origin: 'auto' | 'pending';
  readonly originalAutoTagId?: number | undefined;
  readonly originalAutoTagName?: string | undefined;
  readonly originalAutoAlreadyAssigned?: boolean | undefined;
  readonly originalAutoAlreadyManual?: boolean | undefined;
  readonly originalReason?: PerformerReviewReason | undefined;
  readonly originalCandidates?: readonly PerformerCandidateTag[] | undefined;
}

export type BackfillPerformerDraft =
  | {
      readonly status: 'auto';
      readonly rawName: string;
      readonly normalizedName: string;
      readonly tagId: number;
      readonly tagName: string;
      readonly alreadyAssigned: boolean;
      readonly alreadyManual: boolean;
    }
  | {
      readonly status: 'pending';
      readonly rawName: string;
      readonly normalizedName: string;
      readonly reason: PerformerReviewReason;
      readonly candidateTags: readonly PerformerCandidateTag[];
    }
  | ({
      readonly status: 'bound';
      readonly rawName: string;
      readonly normalizedName: string;
      readonly tagId: number;
      readonly tagName: string;
      readonly rememberRule: boolean;
      readonly rulePolicy: PerformerAliasPolicy;
    } & BackfillPerformerOriginMeta)
  | ({
      readonly status: 'created';
      readonly rawName: string;
      readonly normalizedName: string;
      readonly newTagName: string;
      readonly rememberRule: boolean;
      readonly rulePolicy: PerformerAliasPolicy;
    } & BackfillPerformerOriginMeta)
  | ({
      readonly status: 'skipped';
      readonly rawName: string;
      readonly normalizedName: string;
    } & BackfillPerformerOriginMeta);

export type BackfillDraftState =
  | {
      readonly phase: 'idle';
      readonly mediaId: string;
      readonly codeInput: string;
    }
  | {
      readonly phase: 'fetching';
      readonly mediaId: string;
      readonly codeInput: string;
      readonly requestSeq: number;
    }
  | {
      readonly phase: 'error';
      readonly mediaId: string;
      readonly codeInput: string;
      readonly category: FetchBackfillMetadataResult['category'];
      readonly reason: string;
      readonly sourceUrl: string;
    }
  | {
      readonly phase: 'ready';
      readonly mediaId: string;
      readonly codeInput: string;
      readonly expectedRevision: number;
      readonly provider: string | null;
      readonly sourceUrl: string;
      readonly resolvedCode: string | null;
      readonly title: string;
      readonly mediaDate: string;
      readonly catalogNumber: string;
      readonly remoteTitle: string | null;
      readonly remoteMediaDate: string | null;
      readonly candidateTagNames: readonly string[];
      readonly initialTagPreviews: readonly NormalTagPreviewEntry[];
      readonly pickedTagEntries: readonly NormalTagPreviewEntry[];
      readonly performers: readonly BackfillPerformerDraft[];
      readonly discardedRemoteActresses?: readonly string[] | undefined;
    };

export type ReadyBackfillDraft = Extract<BackfillDraftState, { readonly phase: 'ready' }>;

export type BackfillPerformerResolution =
  | {
      readonly mode: 'bind_existing';
      readonly tagId: number;
      readonly tagName: string;
      readonly rememberRule: boolean;
      readonly rulePolicy: PerformerAliasPolicy;
    }
  | {
      readonly mode: 'create_performer_tag';
      readonly newTagName: string;
      readonly rememberRule: boolean;
      readonly rulePolicy: PerformerAliasPolicy;
    }
  | {
      readonly mode: 'skip';
    }
  | {
      readonly mode: 'reset';
    };

export function createIdleBackfillDraft(
  media: Pick<MediaSearchItem, 'mediaId' | 'catalogNumber' | 'filename' | 'relativePath' | 'title'>,
): BackfillDraftState {
  const route = extractBackfillRouteFromMedia({
    catalogNumber: media.catalogNumber,
    filename: media.filename,
    relativePath: media.relativePath,
    title: media.title,
  });
  return {
    phase: 'idle',
    mediaId: media.mediaId,
    codeInput: route?.parsed.code ?? '',
  };
}

export function createManualBackfillDraft(
  media: Pick<
    MediaSearchItem,
    'mediaId' | 'revision' | 'title' | 'mediaDate' | 'catalogNumber' | 'filename' | 'relativePath'
  >,
  codeInput?: string,
  discardedRemoteActresses?: readonly string[],
): ReadyBackfillDraft {
  const fallbackCode =
    codeInput !== undefined
      ? codeInput
      : (extractBackfillRouteFromMedia({
          catalogNumber: media.catalogNumber,
          filename: media.filename,
          relativePath: media.relativePath,
          title: media.title,
        })?.parsed.code ?? '');
  return {
    phase: 'ready',
    mediaId: media.mediaId,
    codeInput: fallbackCode,
    expectedRevision: media.revision,
    provider: null,
    sourceUrl: '',
    resolvedCode: null,
    title: media.title ?? '',
    mediaDate: media.mediaDate ?? '',
    catalogNumber: media.catalogNumber ?? '',
    remoteTitle: null,
    remoteMediaDate: null,
    candidateTagNames: [],
    initialTagPreviews: [],
    pickedTagEntries: [],
    performers: [],
    ...(discardedRemoteActresses && discardedRemoteActresses.length > 0
      ? { discardedRemoteActresses: [...discardedRemoteActresses] }
      : {}),
  };
}

export function createReadyBackfillDraft(
  codeInput: string,
  res: FetchBackfillMetadataResult,
): BackfillDraftState {
  if (!res.ok || !res.media) {
    return {
      phase: 'error',
      mediaId: res.media?.mediaId ?? '',
      codeInput,
      category: res.category,
      reason: res.reason,
      sourceUrl: res.sourceUrl,
    };
  }

  const autoPerformers: BackfillPerformerDraft[] = res.performers.autoMatched.map((m) => ({
    status: 'auto',
    rawName: m.rawName,
    normalizedName: m.normalizedName,
    tagId: m.tagId,
    tagName: m.tagName,
    alreadyAssigned: m.alreadyAssigned,
    alreadyManual: m.alreadyManual,
  }));

  const pendingPerformers: BackfillPerformerDraft[] = res.performers.pending.map((p) => ({
    status: 'pending',
    rawName: p.rawName,
    normalizedName: p.normalizedName,
    reason: p.reason,
    candidateTags: p.candidateTags,
  }));

  return {
    phase: 'ready',
    mediaId: res.media.mediaId,
    codeInput: res.resolvedCode ?? codeInput,
    expectedRevision: res.media.revision,
    provider: res.provider,
    sourceUrl: res.sourceUrl,
    resolvedCode: res.resolvedCode,
    title: res.suggested?.title ?? res.media.title ?? '',
    mediaDate: res.suggested?.mediaDate ?? res.media.mediaDate ?? '',
    catalogNumber: res.suggested?.catalogNumber ?? res.media.catalogNumber ?? res.resolvedCode ?? '',
    remoteTitle: res.remote?.title ?? null,
    remoteMediaDate: res.remote?.mediaDate ?? null,
    candidateTagNames: res.candidateTagPreviews.map((entry) => entry.rawName),
    initialTagPreviews: res.candidateTagPreviews,
    pickedTagEntries: [],
    performers: [...autoPerformers, ...pendingPerformers],
  };
}

export function countPendingPerformers(draft: BackfillDraftState): number {
  if (draft.phase !== 'ready') return 0;
  let count = 0;
  for (const performer of draft.performers) {
    if (performer.status === 'pending') count += 1;
  }
  return count;
}

export function canApplyBackfillDraft(
  draft: BackfillDraftState,
  degraded: boolean,
  submitting: boolean,
): boolean {
  if (degraded || submitting) return false;
  if (draft.phase !== 'ready') return false;
  return countPendingPerformers(draft) === 0;
}

function extractOriginMeta(performer: BackfillPerformerDraft): BackfillPerformerOriginMeta {
  if (performer.status === 'auto') {
    return {
      origin: 'auto',
      originalAutoTagId: performer.tagId,
      originalAutoTagName: performer.tagName,
      originalAutoAlreadyAssigned: performer.alreadyAssigned,
      originalAutoAlreadyManual: performer.alreadyManual,
    };
  }
  if (performer.status === 'pending') {
    return {
      origin: 'pending',
      originalReason: performer.reason,
      originalCandidates: performer.candidateTags,
    };
  }
  return {
    origin: performer.origin,
    originalAutoTagId: performer.originalAutoTagId,
    originalAutoTagName: performer.originalAutoTagName,
    originalAutoAlreadyAssigned: performer.originalAutoAlreadyAssigned,
    originalAutoAlreadyManual: performer.originalAutoAlreadyManual,
    originalReason: performer.originalReason,
    originalCandidates: performer.originalCandidates,
  };
}

export function resolvePerformerDraftItem(
  draft: ReadyBackfillDraft,
  normalizedName: string,
  nextResolution: BackfillPerformerResolution,
): ReadyBackfillDraft {
  let changed = false;
  const performers = draft.performers.map((item): BackfillPerformerDraft => {
    if (item.normalizedName !== normalizedName) return item;
    changed = true;
    const originMeta = extractOriginMeta(item);

    if (nextResolution.mode === 'reset') {
      if (item.status === 'auto' || item.status === 'pending') return item;
      if (
        originMeta.origin === 'auto' &&
        originMeta.originalAutoTagId !== undefined &&
        originMeta.originalAutoTagName !== undefined
      ) {
        return {
          status: 'auto',
          rawName: item.rawName,
          normalizedName: item.normalizedName,
          tagId: originMeta.originalAutoTagId,
          tagName: originMeta.originalAutoTagName,
          alreadyAssigned: Boolean(originMeta.originalAutoAlreadyAssigned),
          alreadyManual: Boolean(originMeta.originalAutoAlreadyManual),
        };
      }
      return {
        status: 'pending',
        rawName: item.rawName,
        normalizedName: item.normalizedName,
        reason: originMeta.originalReason ?? 'unknown',
        candidateTags: originMeta.originalCandidates ?? [],
      };
    }

    if (nextResolution.mode === 'bind_existing') {
      return {
        status: 'bound',
        rawName: item.rawName,
        normalizedName: item.normalizedName,
        tagId: nextResolution.tagId,
        tagName: nextResolution.tagName,
        rememberRule: nextResolution.rememberRule,
        rulePolicy: nextResolution.rulePolicy,
        ...originMeta,
      };
    }

    if (nextResolution.mode === 'create_performer_tag') {
      return {
        status: 'created',
        rawName: item.rawName,
        normalizedName: item.normalizedName,
        newTagName: nextResolution.newTagName.trim() || item.rawName,
        rememberRule: nextResolution.rememberRule,
        rulePolicy: nextResolution.rulePolicy,
        ...originMeta,
      };
    }

    return {
      status: 'skipped',
      rawName: item.rawName,
      normalizedName: item.normalizedName,
      ...originMeta,
    };
  });

  return changed ? { ...draft, performers } : draft;
}

export function appendCandidateTagToDraft(
  draft: ReadyBackfillDraft,
  rawTagName: string,
  existingMediaTags: readonly MediaTagChip[],
  pickedEntry?: NormalTagPreviewEntry | null,
): ReadyBackfillDraft {
  const trimmed = rawTagName.trim();
  const norm = normalizeTagName(trimmed);
  if (!trimmed || !norm) return draft;

  const existingTagIds = new Set(existingMediaTags.map((tag) => tag.id));
  const existingTagNorms = new Set(existingMediaTags.map((tag) => normalizeTagName(tag.name)));

  if (pickedEntry?.matchedTagId !== null && pickedEntry?.matchedTagId !== undefined) {
    if (existingTagIds.has(pickedEntry.matchedTagId)) return draft;
  }
  if (existingTagNorms.has(norm)) return draft;

  const alreadyInCandidates = draft.candidateTagNames.some((name) => normalizeTagName(name) === norm);
  const nextPicked =
    pickedEntry
      ? [...draft.pickedTagEntries.filter((entry) => normalizeTagName(entry.rawName) !== norm), pickedEntry]
      : draft.pickedTagEntries;

  if (alreadyInCandidates) {
    return nextPicked === draft.pickedTagEntries ? draft : { ...draft, pickedTagEntries: nextPicked };
  }

  return {
    ...draft,
    candidateTagNames: [...draft.candidateTagNames, trimmed],
    pickedTagEntries: nextPicked,
  };
}

export function appendCandidateTagsBatchToDraft(
  draft: ReadyBackfillDraft,
  rawCommaText: string,
  existingMediaTags: readonly MediaTagChip[],
): ReadyBackfillDraft {
  const parts = rawCommaText
    .split(/[\r\n,，、]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  let next = draft;
  for (const part of parts) {
    next = appendCandidateTagToDraft(next, part, existingMediaTags);
  }
  return next;
}

export function removeCandidateTagFromDraft(
  draft: ReadyBackfillDraft,
  indexToRemove: number,
): ReadyBackfillDraft {
  if (indexToRemove < 0 || indexToRemove >= draft.candidateTagNames.length) return draft;
  const removedName = draft.candidateTagNames[indexToRemove]!;
  const removedNorm = normalizeTagName(removedName);
  const nextNames = draft.candidateTagNames.filter((_, idx) => idx !== indexToRemove);
  const stillPresent = nextNames.some((name) => normalizeTagName(name) === removedNorm);
  const nextPicked = stillPresent
    ? draft.pickedTagEntries
    : draft.pickedTagEntries.filter((entry) => normalizeTagName(entry.rawName) !== removedNorm);
  return {
    ...draft,
    candidateTagNames: nextNames,
    pickedTagEntries: nextPicked,
  };
}

export function clearAllCandidateTags(draft: ReadyBackfillDraft): ReadyBackfillDraft {
  if (draft.candidateTagNames.length === 0 && draft.pickedTagEntries.length === 0) return draft;
  return {
    ...draft,
    candidateTagNames: [],
    pickedTagEntries: [],
  };
}

export function removeCandidateTagsByPredicate(
  draft: ReadyBackfillDraft,
  shouldRemove: (tagName: string, index: number) => boolean,
): ReadyBackfillDraft {
  const nextNames: string[] = [];
  for (let i = 0; i < draft.candidateTagNames.length; i++) {
    const name = draft.candidateTagNames[i]!;
    if (!shouldRemove(name, i)) {
      nextNames.push(name);
    }
  }
  if (nextNames.length === draft.candidateTagNames.length) return draft;
  const remainingNorms = new Set(nextNames.map((name) => normalizeTagName(name)).filter(Boolean));
  const nextPicked = draft.pickedTagEntries.filter((entry) =>
    remainingNorms.has(normalizeTagName(entry.rawName)),
  );
  return {
    ...draft,
    candidateTagNames: nextNames,
    pickedTagEntries: nextPicked,
  };
}

export function replaceCandidateTagsFromText(
  draft: ReadyBackfillDraft,
  rawCommaText: string,
  existingMediaTags: readonly MediaTagChip[],
): ReadyBackfillDraft {
  const existingTagNorms = new Set(existingMediaTags.map((tag) => normalizeTagName(tag.name)));
  const parts = rawCommaText
    .split(/[\r\n,，、]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const nextNames: string[] = [];
  for (const part of parts) {
    const norm = normalizeTagName(part);
    if (!norm || seen.has(norm) || existingTagNorms.has(norm)) continue;
    seen.add(norm);
    nextNames.push(part);
  }

  const nextPicked = draft.pickedTagEntries.filter((entry) =>
    seen.has(normalizeTagName(entry.rawName)),
  );
  return {
    ...draft,
    candidateTagNames: nextNames,
    pickedTagEntries: nextPicked,
  };
}

export function buildApplyBackfillInput(
  draft: ReadyBackfillDraft,
  liveTagPreviewEntries?: readonly NormalTagPreviewEntry[],
): ApplyMediaBackfillInput {
  const resolvedMap = buildResolvedTagPreviewMap({
    pickedTagEntries: [...draft.initialTagPreviews, ...draft.pickedTagEntries],
    liveTagPreviewEntries,
  });

  const addTagIds: number[] = [];
  const addTagNames: string[] = [];
  const addTagKinds: TagNameKindHint[] = [];
  const seenTagIds = new Set<number>();
  const seenTagNorms = new Set<string>();

  for (const rawName of draft.candidateTagNames) {
    const trimmed = rawName.trim();
    const norm = normalizeTagName(trimmed);
    if (!trimmed || !norm || seenTagNorms.has(norm)) continue;
    seenTagNorms.add(norm);

    const resolvedEntry = resolvedMap.get(norm);
    const matchedTagId = resolvedEntry?.matchedTagId ?? null;
    if (matchedTagId !== null) {
      if (!seenTagIds.has(matchedTagId)) {
        seenTagIds.add(matchedTagId);
        addTagIds.push(matchedTagId);
      }
    } else {
      addTagNames.push(trimmed);
      if (resolvedEntry?.kind === 'seller' || resolvedEntry?.kind === 'studio') {
        addTagKinds.push({ name: trimmed, kind: resolvedEntry.kind });
      }
    }
  }

  const performerDecisions: BackfillPerformerDecision[] = [];
  for (const performer of draft.performers) {
    if (performer.status === 'auto') {
      performerDecisions.push({
        rawName: performer.rawName,
        mode: 'auto',
        tagId: performer.tagId,
      });
    } else if (performer.status === 'bound') {
      performerDecisions.push({
        rawName: performer.rawName,
        mode: 'bind_existing',
        tagId: performer.tagId,
        rememberRule: performer.rememberRule,
        rulePolicy: performer.rulePolicy,
      });
    } else if (performer.status === 'created') {
      performerDecisions.push({
        rawName: performer.rawName,
        mode: 'create_performer_tag',
        newTagName: performer.newTagName.trim() || performer.rawName,
        rememberRule: performer.rememberRule,
        rulePolicy: performer.rulePolicy,
      });
    } else if (performer.status === 'skipped') {
      performerDecisions.push({
        rawName: performer.rawName,
        mode: 'skip',
      });
    }
  }

  if (performerDecisions.length === 0 && draft.discardedRemoteActresses && draft.discardedRemoteActresses.length > 0) {
    const seenSkipped = new Set<string>();
    for (const rawName of draft.discardedRemoteActresses) {
      const trimmed = rawName.trim();
      const norm = normalizePerformerName(trimmed);
      if (!trimmed || !norm || seenSkipped.has(norm)) continue;
      seenSkipped.add(norm);
      performerDecisions.push({
        rawName: trimmed,
        mode: 'skip',
      });
    }
  }

  return {
    mediaId: draft.mediaId,
    expectedRevision: draft.expectedRevision,
    provider: draft.provider,
    sourceUrl: draft.sourceUrl.trim() || null,
    title: draft.title.trim() || null,
    mediaDate: draft.mediaDate.trim() || null,
    catalogNumber: draft.catalogNumber.trim() || null,
    ...(addTagIds.length > 0 ? { addTagIds } : {}),
    ...(addTagNames.length > 0 ? { addTagNames } : {}),
    ...(addTagKinds.length > 0 ? { addTagKinds } : {}),
    ...(performerDecisions.length > 0 ? { performerDecisions } : {}),
  };
}
