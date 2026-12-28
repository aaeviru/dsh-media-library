import type { TopTagGroup } from '../types.ts';
import { computeTargetRelativePathPreview, formatFileSize } from './ingestion-model.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { PerformerDrawer, PerformerInlineCard } from './PerformerReviewSection.tsx';
import { isSafeHttpUrl } from './safe-http-url.ts';
import { DraftTagEditor } from './ui/DraftTagEditor.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import { useIngestionSession } from './useIngestionSession.ts';

type Translate = (key: MediaLibraryKey) => string;

export interface IngestionPanelProps {
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly degraded: boolean;
  readonly active?: boolean | undefined;
  readonly topGroups?: readonly TopTagGroup[] | undefined;
  readonly refreshToken?: number | undefined;
  readonly onCommitted: () => void;
  readonly onBlacklistChanged?: (() => void) | undefined;
}

export function IngestionPanel({
  t,
  mediaLibrary,
  degraded,
  active = true,
  topGroups,
  refreshToken = 0,
  onCommitted,
  onBlacklistChanged,
}: IngestionPanelProps) {
  const s = useIngestionSession({ t, mediaLibrary, active, onCommitted });
  const { selected, activeDraft, serverFallback } = s;
  const isIndexed = selected?.manifest?.state === 'indexed';
  const detailLocked = s.busy || s.selectedFrozen || degraded || isIndexed;

  return (
    <section data-testid="ingestion-panel" className={css.panel}>
      <div className={css.rowBetween}>
        <strong className={css.sectionTitle}>{t('ingestionHeading')}</strong>
        <div className={css.row}>
          <button
            type="button"
            data-testid="performer-drawer-btn"
            onClick={s.togglePerformerDrawer}
            className={cx(css.btn, (s.pendingQueue.length > 0 || s.remediationCount > 0) && css.btnWarnBorder)}
          >
            {t('performerDrawerBtn')} ({s.pendingQueue.length}
            {s.remediationCount > 0 ? ` / ⚠${s.remediationCount}` : ''})
          </button>
          <button
            type="button"
            data-testid="ingestion-scan-btn"
            disabled={s.busy || degraded}
            onClick={() => void s.runScan(false)}
            className={css.btn}
          >
            {s.busyOp === 'scan' ? t('ingestionScanningBtn') : t('ingestionScanBtn')}
          </button>
          <button
            type="button"
            data-testid="ingestion-reconcile-btn"
            disabled={s.busy || s.executionBusy || degraded}
            onClick={() => void s.handleReconcile()}
            className={css.btn}
          >
            {s.executing?.op === 'reconcile' ? t('ingestionReconcilingBtn') : t('ingestionReconcileBtn')}
          </button>
        </div>
      </div>

      {s.showPerformerDrawer ? (
        <PerformerDrawer
          t={t}
          mediaLibrary={mediaLibrary}
          aliases={s.performerAliases}
          pendingQueue={s.pendingQueue}
          disabled={s.busy || degraded}
          frozenManifestIds={s.frozenManifestIds}
          frozenPerformerNames={s.frozenPerformerNames}
          onChanged={s.handlePerformerChanged}
          onError={s.handlePanelError}
        />
      ) : null}

      {s.busyBannerText ? (
        <div role="status" data-testid="ingestion-busy" className={cx(css.banner, css.bannerInfo)}>
          {s.busyBannerText}
        </div>
      ) : null}

      {s.runningHostTask?.waitingWarning ? (
        <div role="status" data-testid="ingestion-waiting-warning" className={cx(css.banner, css.bannerWarn)}>
          {t('ingestionWaitingWarning')}
        </div>
      ) : null}

      {s.message ? (
        <div role="status" data-testid="ingestion-message" className={css.banner}>
          {s.message}
        </div>
      ) : null}

      {s.error ? (
        <div role="alert" data-testid="ingestion-error" className={cx(css.banner, css.bannerDanger, css.stackSm)}>
          <div>{s.error}</div>
          {isSafeHttpUrl(s.fetchErrorSourceUrl) ? (
            <div>
              <a
                href={s.fetchErrorSourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="ingestion-error-source-link"
                className={css.backfillSourceLink}
              >
                {s.fetchErrorSourceUrl}
              </a>
            </div>
          ) : null}
        </div>
      ) : null}

      {s.entries.length === 0 ? (
        <div data-testid="ingestion-empty" className={css.emptyBox}>
          {t('ingestionEmpty')}
        </div>
      ) : (
        <div data-testid="ingestion-workbench" className={css.ingestionWorkbench}>
          <div className={css.ingestionMasterCol}>
            <div className={css.rowBetween}>
              <span className={css.fieldLabel}>
                {t('ingestionQueueListHeading')} ({s.entries.length})
              </span>
            </div>
            <ul data-testid="ingestion-manifest-list" className={css.ingestionQueueList}>
              {s.entries.map((entry) => (
                <li key={entry.key}>
                  <button
                    type="button"
                    data-testid={entry.manifest ? `ingestion-row-${entry.manifest.id}` : `ingestion-file-${entry.filename}`}
                    onClick={() => s.setSelectedKey(entry.key)}
                    className={cx(css.listRowBtn, entry.key === selected?.key && css.listRowBtnSelected)}
                  >
                    <div><strong>{entry.filename}</strong></div>
                    <div className={css.ingestionQueueMeta}>
                      <code>{entry.manifest?.state ?? 'temp'}</code>
                      {entry.manifest ? <span>/ <code>{entry.manifest.reviewDecision}</code></span> : null}
                      {entry.catalogNumber ? <span>· {entry.catalogNumber}</span> : null}
                      <span>· {Math.round(entry.fileSize / (1024 * 1024))} MB</span>
                      {entry.manifest?.indexedMediaId != null ? <span>· media #{entry.manifest.indexedMediaId}</span> : null}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </div>

          {selected ? (
            <div data-testid="ingestion-detail" className={css.ingestionDetailCard}>
              <div className={css.ingestionDetailBody}>
                <div className={css.rowBetween}>
                  <div>
                    <strong>{t('ingestionTargetLabel')}:</strong>{' '}
                    <code data-testid="ingestion-target-preview">
                      {computeTargetRelativePathPreview(selected, s.targetSubdir, s.autoDateSubdir, activeDraft.mediaDate)}
                    </code>
                  </div>
                  {selected.manifest?.metadataSource?.trim() ? (
                    isSafeHttpUrl(selected.manifest.metadataSource) ? (
                      <a
                        href={selected.manifest.metadataSource.trim()}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="ingestion-source-link"
                        className={css.backfillSourceLink}
                      >
                        {t('ingestionSourceLink')}
                      </a>
                    ) : (
                      <span data-testid="ingestion-source-text" className={css.mutedSm}>
                        ({selected.manifest.metadataSource})
                      </span>
                    )
                  ) : null}
                </div>

                <div className={css.ingestionMetaGrid}>
                  <label className={css.stackSm}>
                    <span className={css.fieldLabel}>{t('ingestionTitleLabel')}</span>
                    <input
                      type="text"
                      data-testid="ingestion-title-input"
                      disabled={s.selectedFrozen || degraded}
                      value={activeDraft.title}
                      onChange={(e) => s.updateDraft(selected.key, { title: e.target.value }, serverFallback)}
                      className={css.control}
                    />
                  </label>
                  <label className={css.stackSm}>
                    <span className={css.fieldLabel}>{t('ingestionDateLabel')}</span>
                    <input
                      type="text"
                      data-testid="ingestion-date-input"
                      disabled={s.selectedFrozen || degraded}
                      placeholder="YYYY-MM-DD"
                      value={activeDraft.mediaDate}
                      onChange={(e) => s.updateDraft(selected.key, { mediaDate: e.target.value }, serverFallback)}
                      className={css.control}
                    />
                  </label>
                </div>

                {s.activePerformerPreview ? (
                  <PerformerInlineCard
                    t={t}
                    preview={s.activePerformerPreview}
                    mediaLibrary={mediaLibrary}
                    disabled={detailLocked}
                    onChanged={s.handlePerformerChanged}
                    onError={s.handlePanelError}
                  />
                ) : null}

                <DraftTagEditor
                  variant="ingestion"
                  t={t}
                  mediaLibrary={mediaLibrary}
                  topGroups={topGroups}
                  refreshToken={refreshToken}
                  scopeKey={selected.key}
                  pills={s.sortedTagPills}
                  tagsText={activeDraft.tagsText}
                  editable={!isIndexed}
                  disabled={s.selectedFrozen || degraded}
                  onChange={s.handleDraftTagsChange}
                  onBlacklistChanged={onBlacklistChanged}
                  onError={s.handlePanelError}
                  onMessage={s.setMessage}
                />

                {s.commitBlockedByPerformer ? (
                  <div role="status" data-testid="performer-commit-gate" className={cx(css.banner, css.bannerWarn)}>
                    ⚠ {t('performerCommitGateHint')}
                  </div>
                ) : null}

                {s.confirmDeleteKey === selected.relativePath && !isIndexed ? (
                  <div role="alert" data-testid="ingestion-delete-confirm-bar" className={cx(css.banner, css.bannerDanger)}>
                    <div>
                      <strong>{selected.filename}</strong> ({formatFileSize(selected.fileSize)}) — {t('ingestionDeleteConfirmPrompt')}
                    </div>
                    <div className={css.rowTight}>
                      <button
                        type="button"
                        data-testid="ingestion-delete-confirm-btn"
                        disabled={s.busy || s.executionBusy || s.selectedFrozen || degraded}
                        onClick={() => void s.handleDeleteStagingFile(selected)}
                        className={css.btn}
                      >
                        {s.busyOp === 'delete' ? t('ingestionDeletingBtn') : t('ingestionDeleteConfirmBtn')}
                      </button>
                      <button
                        type="button"
                        data-testid="ingestion-delete-cancel-btn"
                        disabled={s.busy}
                        onClick={() => s.setConfirmDeleteKey(null)}
                        className={css.btn}
                      >
                        {t('ingestionDeleteCancelBtn')}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className={css.ingestionDetailFooter}>
                <div className={css.rowTight}>
                  <button
                    type="button"
                    data-testid="ingestion-play-btn"
                    disabled={s.busy || s.selectedFrozen}
                    onClick={() => void s.handlePlay(selected)}
                    className={css.btn}
                  >
                    {s.busyOp === 'play' ? t('ingestionPlayingBtn') : t('ingestionPlayBtn')}
                  </button>
                  <button
                    type="button"
                    data-testid="ingestion-fetch-btn"
                    disabled={detailLocked}
                    onClick={() => void s.handleFetch(selected)}
                    className={css.btn}
                  >
                    {s.busyOp === 'fetch' ? t('ingestionFetchingBtn') : t('ingestionFetchBtn')}
                  </button>
                  {!isIndexed ? (
                    <button
                      type="button"
                      data-testid="ingestion-delete-btn"
                      disabled={s.busy || s.executionBusy || s.selectedFrozen || degraded}
                      onClick={() => s.setConfirmDeleteKey(selected.relativePath)}
                      className={css.btn}
                    >
                      {t('ingestionDeleteBtn')}
                    </button>
                  ) : null}
                </div>
                <div className={css.rowTight}>
                  <button
                    type="button"
                    data-testid="ingestion-approve-btn"
                    disabled={detailLocked}
                    onClick={() => void s.handleApprove(selected)}
                    className={css.btn}
                  >
                    {t('ingestionApproveBtn')}
                  </button>
                  <button
                    type="button"
                    data-testid="ingestion-commit-btn"
                    disabled={detailLocked || s.executionBusy || s.commitBlockedByPerformer}
                    onClick={() => void s.handleMoveAndIndex(selected)}
                    className={cx(css.btn, css.btnPrimary)}
                  >
                    {s.executing?.op === 'commit' ? t('ingestionCommittingBtn') : t('ingestionCommitBtn')}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div data-testid="ingestion-no-selection" className={css.emptyBox}>
              {t('ingestionSelectPrompt')}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
