import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { normalizeTagName } from '../domain/normalize.ts';
import type {
  MediaDetailItem,
  MediaSearchItem,
  MediaSortField,
  MediaSortOrder,
  NormalTagPreviewEntry,
  PerformerAliasPolicy,
  PerformerCandidateTag,
  PerformerReviewReason,
  TagSummary,
  TopTagGroup,
} from '../types.ts';
import {
  appendCandidateTagToDraft,
  buildApplyBackfillInput,
  canApplyBackfillDraft,
  clearAllCandidateTags,
  countPendingPerformers,
  createIdleBackfillDraft,
  createManualBackfillDraft,
  createReadyBackfillDraft,
  removeCandidateTagFromDraft,
  removeCandidateTagsByPredicate,
  replaceCandidateTagsFromText,
  resolvePerformerDraftItem,
  type BackfillDraftState,
  type BackfillPerformerDraft,
  type BackfillPerformerResolution,
  type ReadyBackfillDraft,
} from './backfill-draft.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { isSafeHttpUrl } from './safe-http-url.ts';
import {
  resolveDraftTagPills,
  resolveUnresolvedTagStatus,
  selectScopedLiveTagPreviewEntries,
  toPickedTagPreviewEntry,
} from './tag-draft-preview.ts';
import { useLiveTagPreview } from './useLiveTagPreview.ts';
import { MediaSortControls } from './ui/MediaSortControls.tsx';
import { TagPicker } from './ui/TagPicker.tsx';
import { TagQuickBrowser } from './ui/TagQuickBrowser.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import {
  buildTagVisualTooltip,
  getTagBadgeMeta,
  getTagKindBadgeMeta,
  getTagSemanticChipClass,
} from './ui/tag-visuals.ts';

export type TranslateFn = (key: MediaLibraryKey) => string;

export interface MetadataBackfillFocusRequest {
  readonly mediaId: string;
  readonly seq: number;
}

export interface MetadataBackfillPanelProps {
  readonly t: TranslateFn;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly degraded: boolean;
  readonly focusRequest: MetadataBackfillFocusRequest | null;
  readonly topGroups?: readonly TopTagGroup[] | undefined;
  readonly refreshToken?: number | undefined;
  readonly onApplied: () => void;
  readonly onBlacklistChanged?: (() => void) | undefined;
}

const EMPTY_TAG_NAMES: readonly string[] = [];

function performerReasonLabel(t: TranslateFn, reason: PerformerReviewReason): string {
  if (reason === 'ambiguous') return t('performerPendingReasonAmbiguous');
  if (reason === 'archived_target') return t('performerPendingReasonArchived');
  return t('performerPendingReasonUnknown');
}

interface PerformerDraftEditorProps {
  readonly t: TranslateFn;
  readonly performer: BackfillPerformerDraft;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly disabled: boolean;
  readonly onResolve: (resolution: BackfillPerformerResolution) => void;
  readonly onCancelEdit?: (() => void) | undefined;
}

function getInitialCandidateTags(performer: BackfillPerformerDraft): readonly PerformerCandidateTag[] {
  if (performer.status === 'pending') return performer.candidateTags;
  if (performer.status === 'auto') {
    return [{ id: performer.tagId, name: performer.tagName, kind: 'performer' }];
  }
  if (performer.originalCandidates && performer.originalCandidates.length > 0) {
    return performer.originalCandidates;
  }
  if (performer.origin === 'auto' && performer.originalAutoTagId && performer.originalAutoTagName) {
    return [{ id: performer.originalAutoTagId, name: performer.originalAutoTagName, kind: 'performer' }];
  }
  return [];
}

function getInitialReason(performer: BackfillPerformerDraft): PerformerReviewReason | null {
  if (performer.status === 'pending') return performer.reason;
  if (performer.status !== 'auto' && performer.origin === 'pending') {
    return performer.originalReason ?? 'unknown';
  }
  return null;
}

function PerformerDraftEditor({
  t,
  performer,
  mediaLibrary,
  disabled,
  onResolve,
  onCancelEdit,
}: PerformerDraftEditorProps) {
  const candidateTags = useMemo(() => getInitialCandidateTags(performer), [performer]);
  const reason = getInitialReason(performer);

  const initialSelectedTag = useMemo<{ readonly id: number; readonly name: string } | null>(() => {
    if (performer.status === 'bound') return { id: performer.tagId, name: performer.tagName };
    if (performer.status === 'auto') return { id: performer.tagId, name: performer.tagName };
    if (candidateTags.length > 0) {
      return { id: candidateTags[0]!.id, name: candidateTags[0]!.name };
    }
    return null;
  }, [performer, candidateTags]);

  const [pickerQuery, setPickerQuery] = useState(initialSelectedTag?.name ?? '');
  const [tagOptions, setTagOptions] = useState<readonly TagSummary[]>([]);
  const [selectedTag, setSelectedTag] = useState<{ readonly id: number; readonly name: string } | null>(
    initialSelectedTag,
  );
  const [newTagName, setNewTagName] = useState(
    performer.status === 'created' ? performer.newTagName : performer.rawName,
  );
  const [rememberRule, setRememberRule] = useState<boolean>(
    performer.status === 'bound' || performer.status === 'created' ? performer.rememberRule : true,
  );
  const [rulePolicy, setRulePolicy] = useState<PerformerAliasPolicy>(
    performer.status === 'bound' || performer.status === 'created'
      ? performer.rulePolicy
      : reason === 'ambiguous'
        ? 'always_ask'
        : 'auto',
  );

  useEffect(() => {
    let active = true;
    const trimmed = pickerQuery.trim();
    const timer = setTimeout(() => {
      void mediaLibrary
        .listTags({ query: trimmed || undefined, limit: 20 })
        .then((res) => {
          if (!active || !res.ok) return;
          setTagOptions(res.value.tags.filter((tag) => !tag.archived));
        })
        .catch(() => undefined);
    }, 80);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [mediaLibrary, pickerQuery]);

  const normKey = performer.normalizedName;

  return (
    <div
      data-testid={`backfill-performer-editor-${normKey}`}
      className={css.performerPickerCard}
    >
      <div className={css.rowBetween}>
        <span>
          <strong>{performer.rawName}</strong>
          {reason ? (
            <span className={css.warnText}>({performerReasonLabel(t, reason)})</span>
          ) : null}
        </span>
        {onCancelEdit ? (
          <button
            type="button"
            disabled={disabled}
            onClick={onCancelEdit}
            className={cx(css.btn, css.btnXs)}
          >
            {t('performerCancelEditBtn')}
          </button>
        ) : null}
      </div>

      {candidateTags.length > 0 ? (
        <div className={css.rowTight}>
          <span className={css.mutedSm}>{t('backfillPerformerQuickCandidates')}</span>
          {candidateTags.map((cand) => {
            const isSelected = selectedTag?.id === cand.id;
            return (
              <button
                key={cand.id}
                type="button"
                data-testid={`backfill-perf-candidate-${normKey}-${cand.id}`}
                disabled={disabled}
                onClick={() => {
                  setSelectedTag({ id: cand.id, name: cand.name });
                  setPickerQuery(cand.name);
                }}
                className={cx(css.pillChip, isSelected ? css.pillChipActive : css.pillChipWarn)}
              >
                {isSelected ? '✓ ' : ''}#{cand.id} {cand.name}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className={css.row}>
        <TagPicker
          query={pickerQuery}
          onQueryChange={(next) => {
            setPickerQuery(next);
            if (selectedTag && next.trim() !== selectedTag.name) {
              setSelectedTag(null);
            }
          }}
          candidates={tagOptions}
          selectedTagId={selectedTag?.id ?? null}
          getTagBadge={(tag) => getTagBadgeMeta(tag, t)}
          onSelectTag={(tag) => {
            setSelectedTag({ id: tag.id, name: tag.name });
            setPickerQuery(tag.name);
          }}
          placeholder={t('performerSearchTagPlaceholder')}
          noMatchText={t('performerNoMatchingTags')}
          disabled={disabled}
          inputTestId={`backfill-perf-picker-input-${normKey}`}
          dropdownTestId={`backfill-perf-picker-dropdown-${normKey}`}
          optionTestIdPrefix={`backfill-perf-picker-option-${normKey}-`}
          ariaLabel={`${t('performerSearchTagPlaceholder')} (${performer.rawName})`}
        />
        <button
          type="button"
          data-testid={`backfill-perf-bind-btn-${normKey}`}
          disabled={disabled || !selectedTag}
          onClick={() => {
            if (!selectedTag) return;
            onResolve({
              mode: 'bind_existing',
              tagId: selectedTag.id,
              tagName: selectedTag.name,
              rememberRule,
              rulePolicy,
            });
          }}
          className={cx(css.btn, css.btnPrimary)}
        >
          {t('performerBindBtn')}
        </button>
      </div>

      <div className={css.row}>
        <input
          type="text"
          aria-label={t('backfillPerformerNewNameLabel')}
          data-testid={`backfill-perf-new-name-${normKey}`}
          value={newTagName}
          disabled={disabled}
          onChange={(e) => setNewTagName(e.target.value)}
          placeholder={performer.rawName}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid={`backfill-perf-create-btn-${normKey}`}
          disabled={disabled || !newTagName.trim()}
          onClick={() =>
            onResolve({
              mode: 'create_performer_tag',
              newTagName: newTagName.trim(),
              rememberRule,
              rulePolicy,
            })
          }
          className={css.btn}
        >
          {t('performerCreateBtn')}
        </button>
        <button
          type="button"
          data-testid={`backfill-perf-skip-btn-${normKey}`}
          disabled={disabled}
          onClick={() => onResolve({ mode: 'skip' })}
          className={css.btn}
        >
          {t('performerSkipBtn')}
        </button>
      </div>

      <div className={css.row}>
        <label className={css.checkboxLabel}>
          <input
            type="checkbox"
            data-testid={`backfill-perf-remember-${normKey}`}
            checked={rememberRule}
            disabled={disabled}
            onChange={(e) => setRememberRule(e.target.checked)}
          />
          <span>{t('performerRememberRule')}</span>
        </label>

        {rememberRule ? (
          <div className={css.rowTight}>
            <span className={css.mutedSm}>{t('backfillPerformerPolicyLabel')}</span>
            <div role="group" aria-label={t('backfillPerformerPolicyLabel')} className={css.sortSegmented}>
              <button
                type="button"
                data-testid={`backfill-perf-policy-auto-${normKey}`}
                aria-pressed={rulePolicy === 'auto'}
                disabled={disabled}
                onClick={() => setRulePolicy('auto')}
                className={cx(css.sortSegBtn, rulePolicy === 'auto' && css.sortSegBtnActive)}
              >
                {t('backfillPerformerPolicyAuto')}
              </button>
              <button
                type="button"
                data-testid={`backfill-perf-policy-always_ask-${normKey}`}
                aria-pressed={rulePolicy === 'always_ask'}
                disabled={disabled}
                onClick={() => setRulePolicy('always_ask')}
                className={cx(css.sortSegBtn, rulePolicy === 'always_ask' && css.sortSegBtnActive)}
              >
                {t('backfillPerformerPolicyAlwaysAsk')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Standalone Metadata Backfill workbench (`Issue #66`, Variant A master-detail layout).
 * Strictly read-only during fetch & review; writes only on explicit Apply Backfill confirmation.
 */
export function MetadataBackfillPanel({
  t,
  mediaLibrary,
  degraded,
  focusRequest,
  topGroups,
  refreshToken = 0,
  onApplied,
  onBlacklistChanged,
}: MetadataBackfillPanelProps) {
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearchText, setAppliedSearchText] = useState('');
  const [untaggedOnly, setUntaggedOnly] = useState(true);
  const [sortBy, setSortBy] = useState<MediaSortField>('media_date');
  const [sortOrder, setSortOrder] = useState<MediaSortOrder>('desc');
  const [items, setItems] = useState<readonly MediaSearchItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalMatching, setTotalMatching] = useState(0);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [pinnedItem, setPinnedItem] = useState<MediaSearchItem | null>(null);
  const [mediaDetailsById, setMediaDetailsById] = useState<Record<string, MediaDetailItem>>({});
  const [draftsByMediaId, setDraftsByMediaId] = useState<Record<string, BackfillDraftState>>({});
  const [editingPerformerKey, setEditingPerformerKey] = useState<string | null>(null);
  const [tagPickerQuery, setTagPickerQuery] = useState('');
  const [tagsTextInput, setTagsTextInput] = useState('');
  const lastTagsSyncKeyRef = useRef('');
  const [blacklistUndo, setBlacklistUndo] = useState<{
    readonly mediaId: string;
    readonly tagName: string;
    readonly pickedEntry: NormalTagPreviewEntry | null;
    readonly addedToBlacklist: boolean;
  } | null>(null);
  const [chipContextMenu, setChipContextMenu] = useState<{
    readonly tagName: string;
    readonly idx: number;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const chipContextMenuRef = useRef<HTMLDivElement>(null);
  const fetchedActressesByMediaIdRef = useRef<
    Record<string, { readonly revision: number; readonly actresses: readonly string[] }>
  >({});
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const lastHandledFocusSeqRef = useRef(0);

  const loadList = useCallback(
    async (options?: {
      readonly text?: string;
      readonly untaggedOnly?: boolean;
      readonly sortBy?: MediaSortField;
      readonly sortOrder?: MediaSortOrder;
      readonly cursor?: string | null;
      readonly append?: boolean;
    }) => {
      const text = (options?.text ?? appliedSearchText).trim();
      const effectiveUntaggedOnly = options?.untaggedOnly ?? untaggedOnly;
      const effectiveSortBy = options?.sortBy ?? sortBy;
      const effectiveSortOrder = options?.sortOrder ?? sortOrder;
      const isAppend = Boolean(options?.append && options?.cursor);

      const seq = ++listSeqRef.current;
      if (isAppend) {
        setLoadingMore(true);
      } else {
        setLoadingList(true);
        setNextCursor(null);
      }
      setError(null);

      try {
        const res = await mediaLibrary.searchMedia({
          text: text || undefined,
          untaggedOnly: effectiveUntaggedOnly || undefined,
          sortBy: effectiveSortBy,
          sortOrder: effectiveSortOrder,
          cursor: isAppend ? options?.cursor ?? undefined : undefined,
          limit: 50,
        });
        if (seq !== listSeqRef.current) return;
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
          return;
        }
        setItems((prev) => (isAppend ? [...prev, ...res.value.items] : res.value.items));
        setNextCursor(res.value.nextCursor);
        setTotalMatching(res.value.totalMatching);
      } catch (err) {
        if (seq === listSeqRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === listSeqRef.current) {
          setLoadingList(false);
          setLoadingMore(false);
        }
      }
    },
    [appliedSearchText, untaggedOnly, sortBy, sortOrder, mediaLibrary, t],
  );
  useEffect(() => {
    void loadList({
      text: appliedSearchText,
      untaggedOnly,
      sortBy,
      sortOrder,
    });
  }, [appliedSearchText, untaggedOnly, sortBy, sortOrder, loadList]);
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearchText) return;
    const timer = setTimeout(() => {
      setAppliedSearchText(trimmed);
    }, 200);
    return () => clearTimeout(timer);
  }, [searchInput, appliedSearchText]);
  useEffect(() => {
    if (!focusRequest || focusRequest.seq <= lastHandledFocusSeqRef.current) return;
    lastHandledFocusSeqRef.current = focusRequest.seq;
    const targetId = focusRequest.mediaId;
    setSelectedMediaId(targetId);
    setEditingPerformerKey(null);
    setTagPickerQuery('');
    setTagsTextInput('');
    lastTagsSyncKeyRef.current = '';
    setBlacklistUndo(null);
    setChipContextMenu(null);
    setError(null);

    let cancelled = false;
    void mediaLibrary
      .getMedia({ mediaId: targetId })
      .then((res) => {
        if (cancelled || !res.ok || !res.value) return;
        const detail = res.value;
        setMediaDetailsById((prev) => ({ ...prev, [detail.mediaId]: detail }));
        setPinnedItem(detail);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [focusRequest, mediaLibrary]);
  const displayList = useMemo(() => {
    if (!pinnedItem || selectedMediaId !== pinnedItem.mediaId) return items;
    if (items.some((item) => item.mediaId === pinnedItem.mediaId)) return items;
    return [pinnedItem, ...items];
  }, [items, pinnedItem, selectedMediaId]);

  const selectedMedia = useMemo<MediaSearchItem | null>(() => {
    if (!selectedMediaId) return null;
    if (mediaDetailsById[selectedMediaId]) return mediaDetailsById[selectedMediaId]!;
    const fromList = items.find((item) => item.mediaId === selectedMediaId);
    if (fromList) return fromList;
    if (pinnedItem && pinnedItem.mediaId === selectedMediaId) return pinnedItem;
    return null;
  }, [selectedMediaId, mediaDetailsById, items, pinnedItem]);

  const activeDraft = useMemo<BackfillDraftState | null>(() => {
    if (!selectedMedia) return null;
    return draftsByMediaId[selectedMedia.mediaId] ?? createIdleBackfillDraft(selectedMedia);
  }, [selectedMedia, draftsByMediaId]);

  const readyDraft: ReadyBackfillDraft | null =
    activeDraft && activeDraft.phase === 'ready' ? activeDraft : null;

  const updateSelectedDraft = useCallback(
    (updater: (current: BackfillDraftState) => BackfillDraftState) => {
      if (!selectedMedia) return;
      const targetId = selectedMedia.mediaId;
      setDraftsByMediaId((prev) => {
        const current = prev[targetId] ?? createIdleBackfillDraft(selectedMedia);
        return { ...prev, [targetId]: updater(current) };
      });
    },
    [selectedMedia],
  );
  const candidateTagNames = readyDraft?.candidateTagNames ?? EMPTY_TAG_NAMES;
  const { liveState: liveTagPreviewState, requestKey: candidateRequestKey } = useLiveTagPreview({
    mediaLibrary,
    scopeKey: readyDraft ? readyDraft.mediaId : null,
    tagNames: candidateTagNames,
  });

  const sortedCandidateTagPills = useMemo(() => {
    if (!readyDraft) return [];
    const unresolvedStatus = resolveUnresolvedTagStatus(liveTagPreviewState, candidateRequestKey);
    const liveEntries = selectScopedLiveTagPreviewEntries(liveTagPreviewState, candidateRequestKey);
    const mergedStaticPreviews: NormalTagPreviewEntry[] = [
      ...readyDraft.initialTagPreviews,
      ...readyDraft.pickedTagEntries,
    ];
    return resolveDraftTagPills(readyDraft.candidateTagNames, {
      pickedTagEntries: mergedStaticPreviews,
      liveTagPreviewEntries: liveEntries,
      unresolvedStatus,
    });
  }, [readyDraft, liveTagPreviewState, candidateRequestKey]);

  const lockedTagIds = useMemo(
    () => new Set((selectedMedia?.tags ?? []).map((tag) => tag.id)),
    [selectedMedia],
  );

  const activeCandidateTagIds = useMemo(() => {
    const ids = new Set<number>(lockedTagIds);
    for (const pill of sortedCandidateTagPills) {
      if (pill.matchedTagId !== null) ids.add(pill.matchedTagId);
    }
    return ids;
  }, [lockedTagIds, sortedCandidateTagPills]);

  const activeCandidateTagNamesNormalized = useMemo(() => {
    const names = new Set<string>();
    for (const tag of selectedMedia?.tags ?? []) {
      const norm = normalizeTagName(tag.name);
      if (norm) names.add(norm);
    }
    for (const raw of readyDraft?.candidateTagNames ?? EMPTY_TAG_NAMES) {
      const norm = normalizeTagName(raw);
      if (norm) names.add(norm);
    }
    for (const pill of sortedCandidateTagPills) {
      if (pill.matchedTagName) {
        const norm = normalizeTagName(pill.matchedTagName);
        if (norm) names.add(norm);
      }
    }
    return names;
  }, [selectedMedia, readyDraft, sortedCandidateTagPills]);

  const candidateTagsSyncKey = readyDraft
    ? `${readyDraft.mediaId}\u0001${readyDraft.candidateTagNames.join('\0')}`
    : '';
  useEffect(() => {
    if (!readyDraft) {
      lastTagsSyncKeyRef.current = '';
      setTagsTextInput('');
      return;
    }
    if (lastTagsSyncKeyRef.current !== candidateTagsSyncKey) {
      lastTagsSyncKeyRef.current = candidateTagsSyncKey;
      setTagsTextInput(readyDraft.candidateTagNames.join(', '));
    }
  }, [readyDraft, candidateTagsSyncKey]);

  useLayoutEffect(() => {
    const menu = chipContextMenuRef.current;
    if (!chipContextMenu || !menu) return;
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(chipContextMenu.x, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(chipContextMenu.y, window.innerHeight - rect.height - 8));
    if (x !== chipContextMenu.x || y !== chipContextMenu.y) {
      setChipContextMenu({ ...chipContextMenu, x, y });
    }
  }, [chipContextMenu]);

  useEffect(() => {
    if (!chipContextMenu) return;
    const handlePointerDown = (ev: PointerEvent) => {
      if (chipContextMenuRef.current?.contains(ev.target as Node | null)) return;
      setChipContextMenu(null);
    };
    const dismiss = () => setChipContextMenu(null);
    const handleKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') setChipContextMenu(null);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [chipContextMenu]);

  const canBlacklistTags = typeof mediaLibrary.addTagBlacklistEntries === 'function';
  const hasNewCandidateTags = useMemo(
    () => sortedCandidateTagPills.some((pill) => pill.matchedVia === 'new'),
    [sortedCandidateTagPills],
  );

  const handleBlacklistCandidateTag = useCallback(
    async (tagName: string) => {
      if (!selectedMedia || !readyDraft || !mediaLibrary.addTagBlacklistEntries || degraded || submitting) {
        return;
      }
      setChipContextMenu(null);
      setError(null);
      const norm = normalizeTagName(tagName);
      const pickedEntry =
        readyDraft.pickedTagEntries.find((entry) => normalizeTagName(entry.rawName) === norm) ?? null;
      try {
        const res = await mediaLibrary.addTagBlacklistEntries({ names: [tagName] });
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
          return;
        }
        if (!res.value.ok) {
          setError(res.value.message);
          return;
        }
        updateSelectedDraft((cur) =>
          cur.phase === 'ready'
            ? removeCandidateTagsByPredicate(cur, (name) => normalizeTagName(name) === norm)
            : cur,
        );
        setBlacklistUndo({
          mediaId: selectedMedia.mediaId,
          tagName,
          pickedEntry,
          addedToBlacklist: res.value.addedCount > 0,
        });
        onBlacklistChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [selectedMedia, readyDraft, mediaLibrary, degraded, submitting, t, updateSelectedDraft, onBlacklistChanged],
  );

  const handleUndoBlacklist = useCallback(async () => {
    if (!blacklistUndo || !selectedMedia || blacklistUndo.mediaId !== selectedMedia.mediaId) return;
    const undo = blacklistUndo;
    setError(null);
    try {
      if (undo.addedToBlacklist && typeof mediaLibrary.removeTagBlacklistEntry === 'function') {
        const res = await mediaLibrary.removeTagBlacklistEntry({ rawName: undo.tagName });
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
          return;
        }
        if (!res.value.ok) {
          setError(res.value.message);
          return;
        }
        onBlacklistChanged?.();
      }
      updateSelectedDraft((cur) =>
        cur.phase === 'ready'
          ? appendCandidateTagToDraft(cur, undo.tagName, selectedMedia.tags, undo.pickedEntry)
          : cur,
      );
      setBlacklistUndo(null);
      setMessage(t('blacklistUndoneMsg'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [blacklistUndo, selectedMedia, mediaLibrary, t, updateSelectedDraft, onBlacklistChanged]);

  const handleSelectRow = useCallback((item: MediaSearchItem) => {
    setPinnedItem((prev) => (prev && prev.mediaId === item.mediaId ? prev : null));
    setSelectedMediaId(item.mediaId);
    setEditingPerformerKey(null);
    setTagPickerQuery('');
    setTagsTextInput('');
    lastTagsSyncKeyRef.current = '';
    setBlacklistUndo(null);
    setChipContextMenu(null);
    setError(null);
  }, []);

  const handleFetchRemote = useCallback(async () => {
    if (!selectedMedia || !activeDraft) return;
    const targetId = selectedMedia.mediaId;
    const codeText = activeDraft.codeInput.trim();
    const requestSeq = ++fetchSeqRef.current;

    setEditingPerformerKey(null);
    setMessage(null);
    setError(null);
    setDraftsByMediaId((prev) => ({
      ...prev,
      [targetId]: {
        phase: 'fetching',
        mediaId: targetId,
        codeInput: activeDraft.codeInput,
        requestSeq,
      },
    }));

    try {
      const res = await mediaLibrary.fetchBackfillMetadata({
        mediaId: targetId,
        ...(codeText ? { catalogCodeOverride: codeText } : {}),
      });
      if (!res.ok) {
        setDraftsByMediaId((prev) => {
          const cur = prev[targetId];
          if (cur?.phase !== 'fetching' || cur.requestSeq !== requestSeq) return prev;
          return {
            ...prev,
            [targetId]: {
              phase: 'error',
              mediaId: targetId,
              codeInput: activeDraft.codeInput,
              category: 'transient_network',
              reason: res.error.message || t('rpcError'),
              sourceUrl: '',
            },
          };
        });
        return;
      }

      const payload = res.value;
      if (payload.media) {
        const freshMedia = payload.media;
        setMediaDetailsById((prev) => ({ ...prev, [freshMedia.mediaId]: freshMedia }));
        if (payload.ok && payload.remote && payload.remote.actresses.length > 0) {
          fetchedActressesByMediaIdRef.current[freshMedia.mediaId] = {
            revision: freshMedia.revision,
            actresses: [...payload.remote.actresses],
          };
        }
      }

      const nextDraft = createReadyBackfillDraft(activeDraft.codeInput, payload);
      setDraftsByMediaId((prev) => {
        const cur = prev[targetId];
        if (cur?.phase !== 'fetching' || cur.requestSeq !== requestSeq) return prev;
        return {
          ...prev,
          [targetId]: nextDraft.mediaId ? nextDraft : { ...nextDraft, mediaId: targetId },
        };
      });
    } catch (err) {
      setDraftsByMediaId((prev) => {
        const cur = prev[targetId];
        if (cur?.phase !== 'fetching' || cur.requestSeq !== requestSeq) return prev;
        return {
          ...prev,
          [targetId]: {
            phase: 'error',
            mediaId: targetId,
            codeInput: activeDraft.codeInput,
            category: 'transient_network',
            reason: err instanceof Error ? err.message : String(err),
            sourceUrl: '',
          },
        };
      });
    }
  }, [selectedMedia, activeDraft, mediaLibrary, t]);

  const handleCancelDraft = useCallback(() => {
    if (!selectedMedia) return;
    setEditingPerformerKey(null);
    setTagPickerQuery('');
    setTagsTextInput('');
    lastTagsSyncKeyRef.current = '';
    setBlacklistUndo(null);
    setChipContextMenu(null);
    setError(null);
    setDraftsByMediaId((prev) => ({
      ...prev,
      [selectedMedia.mediaId]: createIdleBackfillDraft(selectedMedia),
    }));
  }, [selectedMedia]);

  const handleApplyBackfill = useCallback(async () => {
    if (!selectedMedia || !readyDraft || !canApplyBackfillDraft(readyDraft, degraded, submitting)) {
      return;
    }

    setSubmitting(true);
    setMessage(null);
    setError(null);

    try {
      const liveEntries = selectScopedLiveTagPreviewEntries(liveTagPreviewState, candidateRequestKey);
      const payload = buildApplyBackfillInput(readyDraft, liveEntries);
      const res = await mediaLibrary.applyMediaBackfill(payload);
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }

      if (!res.value.ok) {
        if (res.value.code === 'REVISION_CONFLICT') {
          setError(`${t('backfillRevisionConflictHint')} (${res.value.message})`);
        } else if (res.value.code === 'READ_ONLY_DEGRADED') {
          setError(t('errReadOnlyDegraded'));
        } else {
          setError(res.value.message || t('errGeneric'));
        }
        return;
      }

      const updatedMedia = res.value.media;
      delete fetchedActressesByMediaIdRef.current[updatedMedia.mediaId];
      setMediaDetailsById((prev) => ({ ...prev, [updatedMedia.mediaId]: updatedMedia }));
      setItems((prev) =>
        prev.map((item) => (item.mediaId === updatedMedia.mediaId ? updatedMedia : item)),
      );
      setPinnedItem((prev) => (prev && prev.mediaId === updatedMedia.mediaId ? updatedMedia : prev));
      setEditingPerformerKey(null);
      setTagPickerQuery('');
      setTagsTextInput('');
      lastTagsSyncKeyRef.current = '';
      setBlacklistUndo(null);
      setChipContextMenu(null);
      setDraftsByMediaId((prev) => ({
        ...prev,
        [updatedMedia.mediaId]: createIdleBackfillDraft(updatedMedia),
      }));
      setMessage(
        `${t('backfillApplySuccessPrefix')} #${updatedMedia.mediaId} ${updatedMedia.filename} (+${res.value.addedTagCount} ${t('backfillTagCountSuffix')}, rev ${res.value.revision})`,
      );
      onApplied();
      void loadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [
    selectedMedia,
    readyDraft,
    degraded,
    submitting,
    liveTagPreviewState,
    candidateRequestKey,
    mediaLibrary,
    t,
    onApplied,
    loadList,
  ]);

  const pendingPerformersCount = activeDraft ? countPendingPerformers(activeDraft) : 0;
  const applyAllowed = activeDraft ? canApplyBackfillDraft(activeDraft, degraded, submitting) : false;

  const handleSortFieldChange = useCallback((nextSortBy: MediaSortField) => {
    setPinnedItem(null);
    setSortBy(nextSortBy);
  }, []);

  const handleSortOrderToggle = useCallback(() => {
    setPinnedItem(null);
    setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'));
  }, []);

  return (
    <section data-testid="backfill-panel" className={css.panel}>
      <div className={css.rowBetween}>
        <div>
          <strong className={css.sectionTitle}>{t('backfillHeading')}</strong>
          <div className={css.mutedSm}>{t('backfillSubtitle')}</div>
        </div>
        <div className={css.row}>
          <button
            type="button"
            data-testid="backfill-refresh-btn"
            disabled={loadingList}
            onClick={() => {
              const trimmed = searchInput.trim();
              if (trimmed !== appliedSearchText) {
                setAppliedSearchText(trimmed);
              } else {
                void loadList({ text: trimmed });
              }
            }}
            className={css.btn}
          >
            {t('refresh')}
          </button>
        </div>
      </div>
      <div className={css.backfillToolbar}>
        <input
          type="text"
          data-testid="backfill-search-input"
          value={searchInput}
          onChange={(e) => {
            setPinnedItem(null);
            setSearchInput(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              setPinnedItem(null);
              const trimmed = searchInput.trim();
              if (trimmed !== appliedSearchText) {
                setAppliedSearchText(trimmed);
              } else {
                void loadList({ text: trimmed });
              }
            }
          }}
          placeholder={t('backfillSearchPlaceholder')}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid="backfill-untagged-toggle"
          aria-pressed={untaggedOnly}
          onClick={() => {
            setPinnedItem(null);
            setUntaggedOnly((prev) => !prev);
          }}
          className={cx(css.btn, untaggedOnly && css.btnActive)}
        >
          {t('untaggedOnlyToggle')}
        </button>
        <MediaSortControls
          t={t}
          sortBy={sortBy}
          sortOrder={sortOrder}
          onSortByChange={handleSortFieldChange}
          onSortOrderToggle={handleSortOrderToggle}
          disabled={loadingList}
          testIdPrefix="backfill-"
        />
      </div>
      {degraded ? (
        <div
          role="alert"
          data-testid="backfill-degraded-banner"
          className={cx(css.banner, css.bannerDanger)}
        >
          {t('opsDegradedBanner')}
        </div>
      ) : null}

      {message ? (
        <div role="status" data-testid="backfill-message" className={cx(css.banner, css.bannerSuccess)}>
          {message}
        </div>
      ) : null}

      {error ? (
        <div role="alert" data-testid="backfill-error" className={cx(css.banner, css.bannerDanger)}>
          {error}
        </div>
      ) : null}
      <div data-testid="backfill-workbench" className={css.ingestionWorkbench}>
        <div className={css.ingestionMasterCol}>
          <div className={css.rowBetween}>
            <span className={css.fieldLabel}>
              {t('backfillListHeading')} ({items.length} / {totalMatching})
            </span>
          </div>

          {displayList.length === 0 && !loadingList ? (
            <div data-testid="backfill-empty-list" className={css.emptyBox}>
              {t('backfillEmptyList')}
            </div>
          ) : (
            <ul data-testid="backfill-list" className={css.ingestionQueueList}>
              {displayList.map((item) => {
                const isSelected = selectedMediaId === item.mediaId;
                const isPinnedOnly =
                  pinnedItem?.mediaId === item.mediaId &&
                  !items.some((row) => row.mediaId === item.mediaId);
                return (
                  <li key={item.mediaId}>
                    <button
                      type="button"
                      data-testid={`backfill-row-${item.mediaId}`}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => handleSelectRow(item)}
                      className={cx(css.listRowBtn, isSelected && css.listRowBtnSelected)}
                    >
                      <div className={css.backfillRowTitle}>
                        <strong>{item.filename}</strong>
                      </div>
                      <div className={css.ingestionQueueMeta}>
                        {isPinnedOnly ? (
                          <span className={cx(css.pillChip, css.pillChipActive, css.pillChipStatic)}>
                            {t('backfillPinnedBadge')}
                          </span>
                        ) : null}
                        {item.catalogNumber ? <code>{item.catalogNumber}</code> : null}
                        {item.tags.length === 0 ? (
                          <span className={cx(css.pillChip, css.pillChipWarn, css.pillChipStatic)}>
                            {t('backfillNoTagsBadge')}
                          </span>
                        ) : (
                          <span>
                            {item.tags.length} {t('backfillTagCountSuffix')}
                          </span>
                        )}
                        {item.mediaDate ? <span>· {item.mediaDate}</span> : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {nextCursor ? (
            <div className={css.loadMoreWrap}>
              <button
                type="button"
                data-testid="backfill-load-more-btn"
                disabled={loadingMore || loadingList}
                onClick={() => void loadList({ cursor: nextCursor, append: true })}
                className={cx(css.btn, css.btnSm)}
              >
                {loadingMore ? t('loadingMoreBtn') : t('loadMoreBtn')}
              </button>
            </div>
          ) : null}
        </div>
        <div data-testid="backfill-detail" className={css.ingestionDetailCard}>
          {!selectedMedia || !activeDraft ? (
            <div className={css.ingestionDetailBody}>
              <div className={css.emptyBox}>{t('backfillSelectPrompt')}</div>
            </div>
          ) : (
            <>
              <div className={css.ingestionDetailBody}>
                <div className={css.rowBetween}>
                  <div className={css.stackSm}>
                    <div>
                      <strong>
                        #{selectedMedia.mediaId} {selectedMedia.filename}
                      </strong>{' '}
                      <span className={cx(css.pillChip, css.pillChipStatic)}>
                        rev {selectedMedia.revision}
                      </span>
                    </div>
                    <code className={css.pathCode}>{selectedMedia.relativePath}</code>
                  </div>
                  {readyDraft ? (
                    <div className={css.rowTight}>
                      {readyDraft.provider ? (
                        <span
                          data-testid="backfill-provider-badge"
                          className={cx(css.pillChip, css.pillChipActive, css.pillChipStatic)}
                        >
                          {readyDraft.provider}
                        </span>
                      ) : null}
                      {isSafeHttpUrl(readyDraft.sourceUrl) ? (
                        <a
                          href={readyDraft.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-testid="backfill-source-link"
                          className={css.backfillSourceLink}
                        >
                          {t('backfillSourceLink')}
                        </a>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className={css.stackSm}>
                  <label htmlFor="backfill-code-input-el" className={css.fieldLabel}>
                    {t('backfillCodeLabel')}
                  </label>
                  <div className={css.backfillCodeRow}>
                    <input
                      id="backfill-code-input-el"
                      type="text"
                      data-testid="backfill-code-input"
                      disabled={activeDraft.phase === 'fetching' || submitting}
                      value={activeDraft.codeInput}
                      onChange={(e) => {
                        const nextCode = e.target.value;
                        updateSelectedDraft((cur) => ({ ...cur, codeInput: nextCode }));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && activeDraft.phase !== 'fetching' && !submitting) {
                          e.preventDefault();
                          void handleFetchRemote();
                        }
                      }}
                      placeholder={t('backfillCodePlaceholder')}
                      className={cx(css.control, css.controlFlex)}
                    />
                    <button
                      type="button"
                      data-testid="backfill-fetch-btn"
                      disabled={activeDraft.phase === 'fetching' || submitting}
                      onClick={() => void handleFetchRemote()}
                      className={cx(css.btn, css.btnPrimary)}
                    >
                      {activeDraft.phase === 'fetching'
                        ? t('backfillFetchingBtn')
                        : readyDraft
                          ? t('backfillRefetchBtn')
                          : t('backfillFetchBtn')}
                    </button>
                    {!readyDraft ? (
                      <button
                        type="button"
                        data-testid="backfill-manual-edit-btn"
                        disabled={activeDraft.phase === 'fetching' || submitting || degraded}
                        onClick={() => {
                          setEditingPerformerKey(null);
                          setError(null);
                          const cached = fetchedActressesByMediaIdRef.current[selectedMedia.mediaId];
                          const discardedActresses =
                            cached && cached.revision === selectedMedia.revision
                              ? cached.actresses
                              : undefined;
                          setDraftsByMediaId((prev) => ({
                            ...prev,
                            [selectedMedia.mediaId]: createManualBackfillDraft(
                              selectedMedia,
                              activeDraft.codeInput,
                              discardedActresses,
                            ),
                          }));
                        }}
                        className={css.btn}
                      >
                        {t('backfillManualEditBtn')}
                      </button>
                    ) : null}
                  </div>
                </div>
                {activeDraft.phase === 'error' ? (
                  <div
                    role="alert"
                    data-testid="backfill-fetch-error"
                    className={cx(css.banner, css.bannerWarn, css.stackSm)}
                  >
                    <div>
                      <strong>{t('backfillFetchErrorHeading')}</strong>{' '}
                      <code>[{activeDraft.category}]</code>
                    </div>
                    <div>{activeDraft.reason}</div>
                    {isSafeHttpUrl(activeDraft.sourceUrl) ? (
                      <div>
                        <a
                          href={activeDraft.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={css.backfillSourceLink}
                        >
                          {activeDraft.sourceUrl}
                        </a>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div data-testid="backfill-existing-tags" className={css.backfillSectionBox}>
                  <span className={css.fieldLabel}>{t('backfillExistingTagsHeading')}</span>
                  {selectedMedia.tags.length === 0 ? (
                    <span className={css.mutedSm}>{t('backfillNoExistingTags')}</span>
                  ) : (
                    <div className={css.rowTight}>
                      {selectedMedia.tags.map((tag) => (
                        <span
                          key={tag.id}
                          data-testid={`backfill-existing-tag-${tag.id}`}
                          title={buildTagVisualTooltip(tag.name, tag, t)}
                          className={cx(
                            css.pillChip,
                            css.pillChipStatic,
                            getTagSemanticChipClass(tag),
                          )}
                        >
                          <span>{tag.name}</span>
                          {(tag.activeDescendantCount ?? 0) > 0 ? (
                            <span className={css.subCountBadge}>
                              {t('tagDescendantCountHint').replace(
                                '{count}',
                                String(tag.activeDescendantCount ?? 0),
                              )}
                            </span>
                          ) : null}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                {readyDraft ? (
                  <>
                    <div className={css.backfillMetaGrid3}>
                      <label className={css.stackSm}>
                        <span className={css.fieldLabel}>{t('ingestionTitleLabel')}</span>
                        <input
                          type="text"
                          data-testid="backfill-title-input"
                          disabled={submitting || degraded}
                          value={readyDraft.title}
                          onChange={(e) => {
                            const nextTitle = e.target.value;
                            updateSelectedDraft((cur) =>
                              cur.phase === 'ready' ? { ...cur, title: nextTitle } : cur,
                            );
                          }}
                          className={css.control}
                        />
                      </label>
                      <label className={css.stackSm}>
                        <span className={css.fieldLabel}>{t('ingestionDateLabel')}</span>
                        <input
                          type="text"
                          data-testid="backfill-date-input"
                          disabled={submitting || degraded}
                          placeholder="YYYY-MM-DD"
                          value={readyDraft.mediaDate}
                          onChange={(e) => {
                            const nextDate = e.target.value;
                            updateSelectedDraft((cur) =>
                              cur.phase === 'ready' ? { ...cur, mediaDate: nextDate } : cur,
                            );
                          }}
                          className={css.control}
                        />
                      </label>
                      <label className={css.stackSm}>
                        <span className={css.fieldLabel}>{t('backfillCatalogLabel')}</span>
                        <input
                          type="text"
                          data-testid="backfill-catalog-input"
                          disabled={submitting || degraded}
                          value={readyDraft.catalogNumber}
                          onChange={(e) => {
                            const nextCatalog = e.target.value;
                            updateSelectedDraft((cur) =>
                              cur.phase === 'ready' ? { ...cur, catalogNumber: nextCatalog } : cur,
                            );
                          }}
                          className={css.control}
                        />
                      </label>
                    </div>
                    {readyDraft.performers.length > 0 ? (
                      <div data-testid="backfill-performer-section" className={css.performerCard}>
                        <strong>{t('backfillPerformerHeading')}</strong>
                        {readyDraft.performers.some((p) => p.status !== 'pending') ? (
                          <div className={css.rowTight}>
                            {readyDraft.performers.map((p) => {
                              if (p.status === 'pending') return null;
                              const isEditing = editingPerformerKey === p.normalizedName;
                              const chipTone =
                                p.status === 'auto'
                                  ? css.pillChipSuccess
                                  : p.status === 'bound' || p.status === 'created'
                                    ? css.pillChipActive
                                    : undefined;
                              const label =
                                p.status === 'auto'
                                  ? `✓ ${p.rawName} → #${p.tagId} ${p.tagName} (${t('performerAutoMatched')})`
                                  : p.status === 'bound'
                                    ? `✓ ${p.rawName} → #${p.tagId} ${p.tagName} (${t('backfillPerformerBound')})`
                                    : p.status === 'created'
                                      ? `+ ${p.rawName} → ${p.newTagName} (${t('backfillPerformerCreated')})`
                                      : `${t('performerSkipped')}: ${p.rawName}`;

                              return (
                                <span
                                  key={p.normalizedName}
                                  data-testid={`backfill-performer-chip-${p.normalizedName}`}
                                  data-performer-status={p.status}
                                  className={cx(css.pillChip, css.pillChipStatic, chipTone)}
                                >
                                  <span>{label}</span>
                                  {!submitting && !degraded ? (
                                    <>
                                      <button
                                        type="button"
                                        data-testid={`backfill-performer-edit-${p.normalizedName}`}
                                        onClick={() =>
                                          setEditingPerformerKey(isEditing ? null : p.normalizedName)
                                        }
                                        className={css.inlineLinkBtn}
                                      >
                                        {t('performerEditBtn')}
                                      </button>
                                      {p.status !== 'auto' ? (
                                        <button
                                          type="button"
                                          data-testid={`backfill-performer-reset-${p.normalizedName}`}
                                          onClick={() => {
                                            setEditingPerformerKey(null);
                                            updateSelectedDraft((cur) =>
                                              cur.phase === 'ready'
                                                ? resolvePerformerDraftItem(cur, p.normalizedName, {
                                                    mode: 'reset',
                                                  })
                                                : cur,
                                            );
                                          }}
                                          className={css.inlineLinkBtn}
                                        >
                                          {t('backfillPerformerResetBtn')}
                                        </button>
                                      ) : null}
                                    </>
                                  ) : null}
                                </span>
                              );
                            })}
                          </div>
                        ) : null}
                        {editingPerformerKey
                          ? (() => {
                              const target = readyDraft.performers.find(
                                (p) => p.normalizedName === editingPerformerKey && p.status !== 'pending',
                              );
                              if (!target) return null;
                              return (
                                <PerformerDraftEditor
                                  key={`edit-${target.normalizedName}`}
                                  t={t}
                                  performer={target}
                                  mediaLibrary={mediaLibrary}
                                  disabled={submitting || degraded}
                                  onCancelEdit={() => setEditingPerformerKey(null)}
                                  onResolve={(resolution) => {
                                    setEditingPerformerKey(null);
                                    updateSelectedDraft((cur) =>
                                      cur.phase === 'ready'
                                        ? resolvePerformerDraftItem(
                                            cur,
                                            target.normalizedName,
                                            resolution,
                                          )
                                        : cur,
                                    );
                                  }}
                                />
                              );
                            })()
                          : null}
                        {readyDraft.performers.map((p) => {
                          if (p.status !== 'pending') return null;
                          return (
                            <PerformerDraftEditor
                              key={`pending-${p.normalizedName}`}
                              t={t}
                              performer={p}
                              mediaLibrary={mediaLibrary}
                              disabled={submitting || degraded}
                              onResolve={(resolution) => {
                                updateSelectedDraft((cur) =>
                                  cur.phase === 'ready'
                                    ? resolvePerformerDraftItem(cur, p.normalizedName, resolution)
                                    : cur,
                                );
                              }}
                            />
                          );
                        })}
                      </div>
                    ) : null}
                    <div data-testid="backfill-candidate-tags" className={css.stackSm}>
                      <div className={css.rowBetween}>
                        <span className={css.fieldLabel}>{t('backfillCandidateTagsHeading')}</span>
                        {readyDraft.candidateTagNames.length > 0 ? (
                          <div className={css.rowTight}>
                            {hasNewCandidateTags ? (
                              <button
                                type="button"
                                data-testid="backfill-clear-new-tags-btn"
                                disabled={submitting || degraded}
                                onClick={() => {
                                  const newIndices = new Set(
                                    sortedCandidateTagPills
                                      .filter((pill) => pill.matchedVia === 'new')
                                      .map((pill) => pill.idx),
                                  );
                                  updateSelectedDraft((cur) =>
                                    cur.phase === 'ready'
                                      ? removeCandidateTagsByPredicate(cur, (_name, idx) =>
                                          newIndices.has(idx),
                                        )
                                      : cur,
                                  );
                                }}
                                className={cx(css.btn, css.btnSm)}
                              >
                                {t('batchClearNewTagsBtn')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              data-testid="backfill-clear-all-tags-btn"
                              disabled={submitting || degraded}
                              onClick={() => {
                                updateSelectedDraft((cur) =>
                                  cur.phase === 'ready' ? clearAllCandidateTags(cur) : cur,
                                );
                              }}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('batchClearAllTagsBtn')}
                            </button>
                          </div>
                        ) : null}
                      </div>

                      {blacklistUndo && blacklistUndo.mediaId === selectedMedia.mediaId ? (
                        <div
                          role="status"
                          data-testid="backfill-blacklist-undo-bar"
                          className={cx(css.banner, css.bannerWarn, css.blacklistUndoBar)}
                        >
                          <span>
                            {t('blacklistUndoBannerPrefix')} <strong>{blacklistUndo.tagName}</strong>
                          </span>
                          <button
                            type="button"
                            data-testid="backfill-blacklist-undo-btn"
                            disabled={submitting || degraded}
                            onClick={() => void handleUndoBlacklist()}
                            className={cx(css.btn, css.btnSm)}
                          >
                            {t('blacklistUndoBtn')}
                          </button>
                        </div>
                      ) : null}

                      {sortedCandidateTagPills.length === 0 ? (
                        <span className={css.mutedSm}>{t('backfillCandidateTagsEmpty')}</span>
                      ) : (
                        <div className={css.rowTight}>
                          {sortedCandidateTagPills.map(({ tagName, idx, matchedVia, matchedTagName, kind }) => {
                            const kindBadge = getTagKindBadgeMeta(kind, t);
                            const badgeText =
                              matchedVia === 'name'
                                ? t('tagPreviewExisting')
                                : matchedVia === 'alias'
                                  ? `${t('tagPreviewAlias')}→${matchedTagName ?? ''}`
                                  : matchedVia === 'new'
                                    ? `+ ${t('tagPreviewNew')}`
                                    : matchedVia === 'unavailable'
                                      ? t('tagPreviewUnavailable')
                                      : t('tagPreviewPending');
                            const pillToneClass =
                              matchedVia === 'name' || matchedVia === 'alias'
                                ? (getTagSemanticChipClass({ kind }) ?? css.pillChipSuccess)
                                : matchedVia === 'new'
                                  ? css.pillChipWarnDashed
                                  : undefined;
                            return (
                              <span
                                key={`${tagName}-${idx}`}
                                data-tag-name={tagName}
                                data-match-state={matchedVia}
                                onContextMenu={(ev) => {
                                  if (submitting || degraded) return;
                                  ev.preventDefault();
                                  ev.stopPropagation();
                                  setChipContextMenu({ tagName, idx, x: ev.clientX, y: ev.clientY });
                                }}
                                className={cx(css.pillChip, css.pillChipStatic, pillToneClass)}
                              >
                                <span>{tagName}</span>
                                {kindBadge ? (
                                  <span className={cx(css.kindBadge, kindBadge.className)}>
                                    {kindBadge.label}
                                  </span>
                                ) : null}
                                <span className={css.mutedSm}>({badgeText})</span>
                                <button
                                  type="button"
                                  data-testid={`backfill-remove-tag-${idx}`}
                                  disabled={submitting || degraded}
                                  aria-label={`Remove ${tagName}`}
                                  onClick={() => {
                                    updateSelectedDraft((cur) =>
                                      cur.phase === 'ready'
                                        ? removeCandidateTagFromDraft(cur, idx)
                                        : cur,
                                    );
                                  }}
                                  className={css.chipRemoveBtn}
                                >
                                  ×
                                </button>
                                {canBlacklistTags ? (
                                  <button
                                    type="button"
                                    data-testid={`backfill-blacklist-tag-${idx}`}
                                    disabled={submitting || degraded}
                                    title={t('blacklistQuickActionTitle')}
                                    aria-label={`${t('blacklistQuickActionAriaPrefix')} ${tagName}`}
                                    onClick={() => void handleBlacklistCandidateTag(tagName)}
                                    className={cx(css.chipRemoveBtn, css.chipBlacklistBtn)}
                                  >
                                    ⊘
                                  </button>
                                ) : null}
                              </span>
                            );
                          })}
                        </div>
                      )}

                      <TagQuickBrowser
                        t={t}
                        mediaLibrary={mediaLibrary}
                        topGroups={topGroups}
                        refreshToken={refreshToken}
                        lockedTagIds={lockedTagIds}
                        activeTagIds={activeCandidateTagIds}
                        activeTagNamesNormalized={activeCandidateTagNamesNormalized}
                        selectedTagId={null}
                        onPickTag={(tag) => {
                          const pickedEntry = toPickedTagPreviewEntry(tag);
                          updateSelectedDraft((cur) =>
                            cur.phase === 'ready'
                              ? appendCandidateTagToDraft(
                                  cur,
                                  tag.name,
                                  selectedMedia.tags,
                                  pickedEntry,
                                )
                              : cur,
                          );
                          setTagPickerQuery('');
                        }}
                        onUnpickTag={(tag) => {
                          if (lockedTagIds.has(tag.id)) return;
                          const targetNorm = normalizeTagName(tag.name);
                          const pillByIdx = new Map(
                            sortedCandidateTagPills.map((pill) => [pill.idx, pill]),
                          );
                          updateSelectedDraft((cur) => {
                            if (cur.phase !== 'ready') return cur;
                            let next = cur;
                            for (let i = cur.candidateTagNames.length - 1; i >= 0; i--) {
                              const raw = cur.candidateTagNames[i]!;
                              const pill = pillByIdx.get(i);
                              const matches =
                                normalizeTagName(raw) === targetNorm ||
                                pill?.matchedTagId === tag.id ||
                                (pill?.matchedTagName
                                  ? normalizeTagName(pill.matchedTagName) === targetNorm
                                  : false);
                              if (matches) {
                                next = removeCandidateTagFromDraft(next, i);
                              }
                            }
                            return next;
                          });
                        }}
                        query={tagPickerQuery}
                        onQueryChange={setTagPickerQuery}
                        onCreateTag={(trimmedName) => {
                          updateSelectedDraft((cur) =>
                            cur.phase === 'ready'
                              ? appendCandidateTagToDraft(cur, trimmedName, selectedMedia.tags)
                              : cur,
                          );
                          setTagPickerQuery('');
                        }}
                        placeholder={t('backfillTagPickerPlaceholder')}
                        noMatchText={t('batchNoMatch')}
                        disabled={submitting || degraded}
                        testIdPrefix="backfill-tag-browser"
                        inputTestId="backfill-tag-picker-input"
                        dropdownTestId="backfill-tag-picker-dropdown"
                        optionTestIdPrefix="backfill-tag-picker-option-"
                        createOptionTestId="backfill-tag-picker-create"
                      />

                      <input
                        type="text"
                        data-testid="backfill-tags-input"
                        aria-label={t('backfillTagsInputLabel')}
                        disabled={submitting || degraded}
                        value={tagsTextInput}
                        onChange={(e) => {
                          const nextText = e.target.value;
                          setTagsTextInput(nextText);
                          updateSelectedDraft((cur) => {
                            if (cur.phase !== 'ready') return cur;
                            const nextDraft = replaceCandidateTagsFromText(
                              cur,
                              nextText,
                              selectedMedia.tags,
                            );
                            lastTagsSyncKeyRef.current = `${nextDraft.mediaId}\u0001${nextDraft.candidateTagNames.join('\0')}`;
                            return nextDraft;
                          });
                        }}
                        placeholder={t('backfillTagsInputPlaceholder')}
                        className={cx(css.control, css.controlFull)}
                      />
                    </div>
                    {pendingPerformersCount > 0 ? (
                      <div
                        role="status"
                        data-testid="backfill-pending-gate"
                        className={cx(css.banner, css.bannerWarn)}
                      >
                        ⚠ {t('backfillPendingGateHint')} ({pendingPerformersCount})
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
              {readyDraft ? (
                <div className={css.ingestionDetailFooter}>
                  <span className={css.mutedSm}>{t('backfillFooterSafetyHint')}</span>
                  <div className={css.rowTight}>
                    <button
                      type="button"
                      data-testid="backfill-cancel-btn"
                      disabled={submitting}
                      onClick={handleCancelDraft}
                      className={css.btn}
                    >
                      {t('backfillCancelBtn')}
                    </button>
                    <button
                      type="button"
                      data-testid="backfill-apply-btn"
                      disabled={!applyAllowed}
                      onClick={() => void handleApplyBackfill()}
                      className={cx(css.btn, css.btnPrimary)}
                    >
                      {submitting ? t('backfillApplyingBtn') : t('backfillApplyBtn')}
                    </button>
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

      {chipContextMenu ? (
        <div
          ref={chipContextMenuRef}
          role="menu"
          data-testid="backfill-tag-context-menu"
          style={{ left: chipContextMenu.x, top: chipContextMenu.y }}
          className={css.contextMenu}
        >
          <div className={css.contextMenuHead}>{chipContextMenu.tagName}</div>
          <button
            type="button"
            role="menuitem"
            data-testid="backfill-ctx-remove-tag"
            disabled={submitting || degraded}
            onClick={() => {
              const targetIdx = chipContextMenu.idx;
              setChipContextMenu(null);
              updateSelectedDraft((cur) =>
                cur.phase === 'ready' ? removeCandidateTagFromDraft(cur, targetIdx) : cur,
              );
            }}
            className={css.contextMenuItem}
          >
            {t('tagChipContextMenuRemove')}
          </button>
          {canBlacklistTags ? (
            <button
              type="button"
              role="menuitem"
              data-testid="backfill-ctx-blacklist-tag"
              disabled={submitting || degraded}
              onClick={() => void handleBlacklistCandidateTag(chipContextMenu.tagName)}
              className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
            >
              {t('tagChipContextMenuBlacklist')}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
