import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  normalizeTagName,
  type MediaDetailItem,
  type MediaSearchItem,
  type MediaSortField,
  type MediaSortOrder,
  type NormalTagPreviewEntry,
  type PerformerAliasPolicy,
  type PerformerCandidateTag,
  type PerformerReviewReason,
  type TagSummary,
} from '../types.ts';
import {
  appendCandidateTagToDraft,
  buildApplyBackfillInput,
  canApplyBackfillDraft,
  countPendingPerformers,
  createIdleBackfillDraft,
  createReadyBackfillDraft,
  removeCandidateTagFromDraft,
  resolvePerformerDraftItem,
  type BackfillDraftState,
  type BackfillPerformerDraft,
  type BackfillPerformerResolution,
  type ReadyBackfillDraft,
} from './backfill-draft.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import {
  buildDraftTagRequestKey,
  EMPTY_LIVE_TAG_PREVIEW_STATE,
  resolveDraftTagPills,
  resolveUnresolvedTagStatus,
  selectScopedLiveTagPreviewEntries,
  TagPreviewRequestTracker,
  toPickedTagPreviewEntry,
  type LiveTagPreviewState,
} from './tag-draft-preview.ts';
import { MediaSortControls } from './ui/MediaSortControls.tsx';
import { TagPicker } from './ui/TagPicker.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';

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
  readonly onApplied: () => void;
}

const SAFE_HTTP_URL_RE = /^https?:\/\//i;

function isSafeHttpUrl(url: string | null | undefined): url is string {
  return typeof url === 'string' && SAFE_HTTP_URL_RE.test(url.trim());
}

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
  onApplied,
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
  const [tagCandidates, setTagCandidates] = useState<readonly TagSummary[]>([]);
  const [liveTagPreviewState, setLiveTagPreviewState] = useState<LiveTagPreviewState>(
    EMPTY_LIVE_TAG_PREVIEW_STATE,
  );
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const fetchSeqRef = useRef(0);
  const lastHandledFocusSeqRef = useRef(0);
  const tagPreviewTrackerRef = useRef<TagPreviewRequestTracker | null>(null);
  if (tagPreviewTrackerRef.current === null) {
    tagPreviewTrackerRef.current = new TagPreviewRequestTracker();
  }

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
  useEffect(() => {
    if (!readyDraft) return;
    let active = true;
    const trimmed = tagPickerQuery.trim();
    void mediaLibrary
      .listTags({ query: trimmed || undefined, limit: 30 })
      .then((res) => {
        if (!active || !res.ok) return;
        setTagCandidates(res.value.tags.filter((tag) => !tag.archived));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [mediaLibrary, tagPickerQuery, readyDraft !== null]);
  const candidateTagNames = readyDraft?.candidateTagNames ?? [];
  const candidateRequestKey = useMemo(
    () => buildDraftTagRequestKey(candidateTagNames),
    [candidateTagNames],
  );
  const candidateTagNamesRef = useRef<readonly string[]>(candidateTagNames);
  candidateTagNamesRef.current = candidateTagNames;

  useEffect(() => {
    const tracker = tagPreviewTrackerRef.current!;
    if (!readyDraft || candidateTagNamesRef.current.length === 0) {
      tracker.invalidate();
      setLiveTagPreviewState(EMPTY_LIVE_TAG_PREVIEW_STATE);
      return;
    }

    const names = candidateTagNamesRef.current;
    let cancelled = false;
    const seq = tracker.next();
    setLiveTagPreviewState({ status: 'pending', requestKey: candidateRequestKey, entries: [] });

    const timer = setTimeout(() => {
      void mediaLibrary
        .previewTagNames({ names })
        .then((res) => {
          if (cancelled || !tracker.isCurrent(seq)) return;
          if (!res.ok) {
            setLiveTagPreviewState({
              status: 'unavailable',
              requestKey: candidateRequestKey,
              entries: [],
            });
            return;
          }
          setLiveTagPreviewState({
            status: 'ready',
            requestKey: candidateRequestKey,
            entries: res.value,
          });
        })
        .catch(() => {
          if (cancelled || !tracker.isCurrent(seq)) return;
          setLiveTagPreviewState({
            status: 'unavailable',
            requestKey: candidateRequestKey,
            entries: [],
          });
        });
    }, 150);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mediaLibrary, readyDraft?.mediaId, candidateRequestKey]);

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

  const trimmedTagQuery = tagPickerQuery.trim();
  const hasExactCandidateTagMatch = useMemo(() => {
    if (!trimmedTagQuery) return true;
    const norm = normalizeTagName(trimmedTagQuery);
    return tagCandidates.some(
      (tag) =>
        normalizeTagName(tag.name) === norm ||
        tag.aliases.some((alias) => normalizeTagName(alias) === norm),
    );
  }, [tagCandidates, trimmedTagQuery]);

  const handleSelectRow = useCallback((item: MediaSearchItem) => {
    setPinnedItem((prev) => (prev && prev.mediaId === item.mediaId ? prev : null));
    setSelectedMediaId(item.mediaId);
    setEditingPerformerKey(null);
    setTagPickerQuery('');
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
      setMediaDetailsById((prev) => ({ ...prev, [updatedMedia.mediaId]: updatedMedia }));
      setItems((prev) =>
        prev.map((item) => (item.mediaId === updatedMedia.mediaId ? updatedMedia : item)),
      );
      setPinnedItem((prev) => (prev && prev.mediaId === updatedMedia.mediaId ? updatedMedia : prev));
      setEditingPerformerKey(null);
      setTagPickerQuery('');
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
                          className={cx(css.pillChip, css.pillChipStatic)}
                        >
                          {tag.name}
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
                      <span className={css.fieldLabel}>{t('backfillCandidateTagsHeading')}</span>
                      {sortedCandidateTagPills.length === 0 ? (
                        <span className={css.mutedSm}>{t('backfillCandidateTagsEmpty')}</span>
                      ) : (
                        <div className={css.rowTight}>
                          {sortedCandidateTagPills.map(({ tagName, idx, matchedVia, matchedTagName }) => {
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
                                ? css.pillChipSuccess
                                : matchedVia === 'new'
                                  ? css.pillChipWarnDashed
                                  : undefined;
                            return (
                              <span
                                key={`${tagName}-${idx}`}
                                data-tag-name={tagName}
                                data-match-state={matchedVia}
                                className={cx(css.pillChip, css.pillChipStatic, pillToneClass)}
                              >
                                <span>{tagName}</span>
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
                              </span>
                            );
                          })}
                        </div>
                      )}

                      <TagPicker
                        query={tagPickerQuery}
                        onQueryChange={setTagPickerQuery}
                        candidates={tagCandidates}
                        selectedTagId={null}
                        onSelectTag={(tag) => {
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
                        showCreateOption={Boolean(trimmedTagQuery && !hasExactCandidateTagMatch)}
                        createOptionText={`+ ${t('batchCreateAndAdd')} “${trimmedTagQuery}”`}
                        onCreateTag={() => {
                          updateSelectedDraft((cur) =>
                            cur.phase === 'ready'
                              ? appendCandidateTagToDraft(cur, trimmedTagQuery, selectedMedia.tags)
                              : cur,
                          );
                          setTagPickerQuery('');
                        }}
                        placeholder={t('backfillTagPickerPlaceholder')}
                        noMatchText={t('batchNoMatch')}
                        disabled={submitting || degraded}
                        inputTestId="backfill-tag-picker-input"
                        dropdownTestId="backfill-tag-picker-dropdown"
                        optionTestIdPrefix="backfill-tag-picker-option-"
                        createOptionTestId="backfill-tag-picker-create"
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
    </section>
  );
}
