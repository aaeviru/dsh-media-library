import { useMemo, useRef, useState } from 'react';
import { normalizeTagName } from '../domain/normalize.ts';
import type { NormalTagPreviewEntry, TopTagGroup } from '../types.ts';
import {
  buildApplyBackfillInput,
  canApplyBackfillDraft,
  countPendingPerformers,
  createIdleBackfillDraft,
  createManualBackfillDraft,
  createReadyBackfillDraft,
  resolvePerformerDraftItem,
  type BackfillDraftState,
  type BackfillPerformerResolution,
  type ReadyBackfillDraft,
} from './backfill-draft.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { PerformerDraftSection } from './PerformerDraftSection.tsx';
import { isSafeHttpUrl } from './safe-http-url.ts';
import {
  resolveDraftTagPills,
  resolveUnresolvedTagStatus,
  selectScopedLiveTagPreviewEntries,
  upsertTagPreviewEntry,
} from './tag-draft-preview.ts';
import { DraftTagEditor, type DraftTagChange } from './ui/DraftTagEditor.tsx';
import { MediaSortControls } from './ui/MediaSortControls.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import { buildTagVisualTooltip, getTagSemanticChipClass } from './ui/tag-visuals.ts';
import { useBackfillMediaList, type BackfillFocusRequest } from './useBackfillMediaList.ts';
import { useLiveTagPreview } from './useLiveTagPreview.ts';

export type TranslateFn = (key: MediaLibraryKey) => string;

export type MetadataBackfillFocusRequest = BackfillFocusRequest;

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

/**
 * Standalone Metadata Backfill workbench; read-only during fetch/review and writes only on explicit Apply.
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
  const [draftsByMediaId, setDraftsByMediaId] = useState<Record<string, BackfillDraftState>>({});
  const fetchedActressesByMediaIdRef = useRef<
    Record<string, { readonly revision: number; readonly actresses: readonly string[] }>
  >({});
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fetchSeqRef = useRef(0);

  const list = useBackfillMediaList({ mediaLibrary, t, focusRequest, onError: setError });
  const { selectedMedia } = list;

  const activeDraft = useMemo<BackfillDraftState | null>(() => {
    if (!selectedMedia) return null;
    return draftsByMediaId[selectedMedia.mediaId] ?? createIdleBackfillDraft(selectedMedia);
  }, [selectedMedia, draftsByMediaId]);

  const readyDraft: ReadyBackfillDraft | null =
    activeDraft && activeDraft.phase === 'ready' ? activeDraft : null;

  const updateSelectedDraft = (updater: (current: BackfillDraftState) => BackfillDraftState) => {
    if (!selectedMedia) return;
    const targetId = selectedMedia.mediaId;
    setDraftsByMediaId((prev) => ({
      ...prev,
      [targetId]: updater(prev[targetId] ?? createIdleBackfillDraft(selectedMedia)),
    }));
  };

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

  const handleCandidateTagsChange = (change: DraftTagChange) => {
    updateSelectedDraft((cur) => {
      if (cur.phase !== 'ready') return cur;
      const activeNorms = new Set(change.tagNames.map((name) => normalizeTagName(name)).filter(Boolean));
      let nextPicked = cur.pickedTagEntries.filter((entry) =>
        activeNorms.has(normalizeTagName(entry.rawName)),
      );
      if (change.pickedEntry) nextPicked = upsertTagPreviewEntry(nextPicked, change.pickedEntry);
      return { ...cur, candidateTagNames: change.tagNames, pickedTagEntries: nextPicked };
    });
  };

  const handleResolvePerformer = (normalizedName: string, resolution: BackfillPerformerResolution) => {
    updateSelectedDraft((cur) =>
      cur.phase === 'ready' ? resolvePerformerDraftItem(cur, normalizedName, resolution) : cur,
    );
  };

  const setFetchError = (targetId: string, codeInput: string, requestSeq: number, reason: string) => {
    setDraftsByMediaId((prev) => {
      const cur = prev[targetId];
      if (cur?.phase !== 'fetching' || cur.requestSeq !== requestSeq) return prev;
      return {
        ...prev,
        [targetId]: {
          phase: 'error',
          mediaId: targetId,
          codeInput,
          category: 'transient_network',
          reason,
          sourceUrl: '',
        },
      };
    });
  };

  const handleFetchRemote = async () => {
    if (!selectedMedia || !activeDraft) return;
    const targetId = selectedMedia.mediaId;
    const codeText = activeDraft.codeInput.trim();
    const requestSeq = ++fetchSeqRef.current;

    setMessage(null);
    setError(null);
    setDraftsByMediaId((prev) => ({
      ...prev,
      [targetId]: { phase: 'fetching', mediaId: targetId, codeInput: activeDraft.codeInput, requestSeq },
    }));

    try {
      const res = await mediaLibrary.fetchBackfillMetadata({
        mediaId: targetId,
        ...(codeText ? { catalogCodeOverride: codeText } : {}),
      });
      if (!res.ok) {
        setFetchError(targetId, activeDraft.codeInput, requestSeq, res.error.message || t('rpcError'));
        return;
      }
      const payload = res.value;
      if (payload.media) {
        const freshMedia = payload.media;
        list.recordMediaDetail(freshMedia);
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
        return { ...prev, [targetId]: nextDraft.mediaId ? nextDraft : { ...nextDraft, mediaId: targetId } };
      });
    } catch (err) {
      setFetchError(
        targetId,
        activeDraft.codeInput,
        requestSeq,
        err instanceof Error ? err.message : String(err),
      );
    }
  };

  const handleCancelDraft = () => {
    if (!selectedMedia) return;
    setError(null);
    setDraftsByMediaId((prev) => ({
      ...prev,
      [selectedMedia.mediaId]: createIdleBackfillDraft(selectedMedia),
    }));
  };

  const handleApplyBackfill = async () => {
    if (!selectedMedia || !readyDraft || !canApplyBackfillDraft(readyDraft, degraded, submitting)) return;

    setSubmitting(true);
    setMessage(null);
    setError(null);
    try {
      const liveEntries = selectScopedLiveTagPreviewEntries(liveTagPreviewState, candidateRequestKey);
      const res = await mediaLibrary.applyMediaBackfill(buildApplyBackfillInput(readyDraft, liveEntries));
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
      list.applyUpdatedMedia(updatedMedia);
      setDraftsByMediaId((prev) => ({
        ...prev,
        [updatedMedia.mediaId]: createIdleBackfillDraft(updatedMedia),
      }));
      setMessage(
        `${t('backfillApplySuccessPrefix')} #${updatedMedia.mediaId} ${updatedMedia.filename} (+${res.value.addedTagCount} ${t('backfillTagCountSuffix')}, rev ${res.value.revision})`,
      );
      onApplied();
      list.reloadList();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const pendingPerformersCount = activeDraft ? countPendingPerformers(activeDraft) : 0;
  const applyAllowed = activeDraft ? canApplyBackfillDraft(activeDraft, degraded, submitting) : false;
  const draftScopeKey = selectedMedia ? `${selectedMedia.mediaId}:${focusRequest?.seq ?? 0}` : '';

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
            disabled={list.loadingList}
            onClick={() => list.submitSearch(false)}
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
          value={list.searchInput}
          onChange={(e) => list.changeSearchInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') list.submitSearch(true);
          }}
          placeholder={t('backfillSearchPlaceholder')}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid="backfill-untagged-toggle"
          aria-pressed={list.untaggedOnly}
          onClick={list.toggleUntaggedOnly}
          className={cx(css.btn, list.untaggedOnly && css.btnActive)}
        >
          {t('untaggedOnlyToggle')}
        </button>
        <MediaSortControls
          t={t}
          sortBy={list.sortBy}
          sortOrder={list.sortOrder}
          onSortByChange={list.changeSortBy}
          onSortOrderToggle={list.toggleSortOrder}
          disabled={list.loadingList}
          testIdPrefix="backfill-"
        />
      </div>

      {degraded ? (
        <div role="alert" data-testid="backfill-degraded-banner" className={cx(css.banner, css.bannerDanger)}>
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
              {t('backfillListHeading')} ({list.items.length} / {list.totalMatching})
            </span>
          </div>

          {list.displayList.length === 0 && !list.loadingList ? (
            <div data-testid="backfill-empty-list" className={css.emptyBox}>
              {t('backfillEmptyList')}
            </div>
          ) : (
            <ul data-testid="backfill-list" className={css.ingestionQueueList}>
              {list.displayList.map((item) => {
                const isSelected = list.selectedMediaId === item.mediaId;
                const isPinnedOnly =
                  list.pinnedItem?.mediaId === item.mediaId &&
                  !list.items.some((row) => row.mediaId === item.mediaId);
                return (
                  <li key={item.mediaId}>
                    <button
                      type="button"
                      data-testid={`backfill-row-${item.mediaId}`}
                      aria-current={isSelected ? 'true' : undefined}
                      onClick={() => list.selectRow(item)}
                      className={cx(css.listRowBtn, isSelected && css.listRowBtnSelected)}
                    >
                      <div className={css.backfillRowTitle}><strong>{item.filename}</strong></div>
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
                          <span>{item.tags.length} {t('backfillTagCountSuffix')}</span>
                        )}
                        {item.mediaDate ? <span>· {item.mediaDate}</span> : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {list.nextCursor ? (
            <div className={css.loadMoreWrap}>
              <button
                type="button"
                data-testid="backfill-load-more-btn"
                disabled={list.loadingMore || list.loadingList}
                onClick={list.loadMore}
                className={cx(css.btn, css.btnSm)}
              >
                {list.loadingMore ? t('loadingMoreBtn') : t('loadMoreBtn')}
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
                      <strong>#{selectedMedia.mediaId} {selectedMedia.filename}</strong>{' '}
                      <span className={cx(css.pillChip, css.pillChipStatic)}>rev {selectedMedia.revision}</span>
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
                          setError(null);
                          const cached = fetchedActressesByMediaIdRef.current[selectedMedia.mediaId];
                          const discardedActresses =
                            cached && cached.revision === selectedMedia.revision ? cached.actresses : undefined;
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
                  <div role="alert" data-testid="backfill-fetch-error" className={cx(css.banner, css.bannerWarn, css.stackSm)}>
                    <div>
                      <strong>{t('backfillFetchErrorHeading')}</strong> <code>[{activeDraft.category}]</code>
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
                          className={cx(css.pillChip, css.pillChipStatic, getTagSemanticChipClass(tag))}
                        >
                          <span>{tag.name}</span>
                          {(tag.activeDescendantCount ?? 0) > 0 ? (
                            <span className={css.subCountBadge}>
                              {t('tagDescendantCountHint').replace('{count}', String(tag.activeDescendantCount ?? 0))}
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
                            updateSelectedDraft((cur) => (cur.phase === 'ready' ? { ...cur, title: nextTitle } : cur));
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
                            updateSelectedDraft((cur) => (cur.phase === 'ready' ? { ...cur, mediaDate: nextDate } : cur));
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
                            updateSelectedDraft((cur) => (cur.phase === 'ready' ? { ...cur, catalogNumber: nextCatalog } : cur));
                          }}
                          className={css.control}
                        />
                      </label>
                    </div>

                    <PerformerDraftSection
                      t={t}
                      mediaLibrary={mediaLibrary}
                      performers={readyDraft.performers}
                      disabled={submitting || degraded}
                      scopeKey={draftScopeKey}
                      onResolve={handleResolvePerformer}
                    />

                    <DraftTagEditor
                      variant="backfill"
                      t={t}
                      mediaLibrary={mediaLibrary}
                      topGroups={topGroups}
                      refreshToken={refreshToken}
                      scopeKey={draftScopeKey}
                      pills={sortedCandidateTagPills}
                      lockedTags={selectedMedia.tags}
                      disabled={submitting || degraded}
                      onChange={handleCandidateTagsChange}
                      onBlacklistChanged={onBlacklistChanged}
                      onError={setError}
                      onMessage={setMessage}
                    />

                    {pendingPerformersCount > 0 ? (
                      <div role="status" data-testid="backfill-pending-gate" className={cx(css.banner, css.bannerWarn)}>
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
