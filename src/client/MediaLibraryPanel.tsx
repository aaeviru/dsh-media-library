import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  LibraryOverview,
  MediaActionErrorCode,
  MediaActionResult,
  MediaFileStatus,
  OpsStatus,
  SpikeStatus,
} from '../types.ts';
import { DiagnosticsImportDrawer } from './DiagnosticsImportDrawer.tsx';
import { IngestionPanel } from './IngestionPanel.tsx';
import { LibrarySearchView } from './LibrarySearchView.tsx';
import {
  MetadataBackfillPanel,
  type MetadataBackfillFocusRequest,
} from './MetadataBackfillPanel.tsx';
import { OpsDrawer } from './OpsDrawer.tsx';
import {
  TagManagementPanel,
  type TagManagementFocusRequest,
} from './TagManagementPanel.tsx';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { Button, cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import { useMediaLibrarySearch } from './useMediaLibrarySearch.ts';

type Translate = (key: MediaLibraryKey) => string;

type ActiveTab = 'library' | 'ingestion' | 'backfill' | 'tags' | 'ops' | 'diagnostics';

let persistedActiveTab: ActiveTab = 'library';

function mapErrorCodeToMediaStatus(code: MediaActionErrorCode): MediaFileStatus | null {
  switch (code) {
    case 'FILE_NOT_FOUND':
      return 'missing';
    case 'NAS_OFFLINE_OR_TIMEOUT':
      return 'offline';
    case 'UNMAPPED_ROOT':
    case 'DISABLED_ROOT':
    case 'INVALID_UNC_ROOT':
      return 'unmapped';
    case 'PERMISSION_DENIED':
      return 'permission_denied';
    default:
      return null;
  }
}

export function MediaLibraryPanel({
  t,
  mediaLibrary,
}: {
  t: Translate;
  mediaLibrary: MediaLibraryNamespace;
}) {
  const [status, setStatus] = useState<SpikeStatus | null>(null);
  const [overview, setOverview] = useState<LibraryOverview | null>(null);
  const [opsStatus, setOpsStatus] = useState<OpsStatus | null>(null);
  const [activeTab, setActiveTabState] = useState<ActiveTab>(() => persistedActiveTab);
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<ActiveTab>>(
    () => new Set<ActiveTab>(['library', persistedActiveTab]),
  );

  const [backfillFocusRequest, setBackfillFocusRequest] =
    useState<MetadataBackfillFocusRequest | null>(null);
  const backfillFocusSeqRef = useRef(0);
  const [tagMgmtFocusRequest, setTagMgmtFocusRequest] =
    useState<TagManagementFocusRequest | null>(null);
  const tagMgmtFocusSeqRef = useRef(0);
  const [tagMgmtRefreshToken, setTagMgmtRefreshToken] = useState(0);
  const [tagCatalogRefreshToken, setTagCatalogRefreshToken] = useState(0);
  const [blacklistRefreshToken, setBlacklistRefreshToken] = useState(0);

  const [pendingMediaId, setPendingMediaId] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<MediaActionResult | null>(null);
  const [mediaOpStatus, setMediaOpStatus] = useState<{
    readonly ok: boolean;
    readonly message: string;
  } | null>(null);

  const search = useMediaLibrarySearch({ t, mediaLibrary });

  const selectTab = useCallback((next: ActiveTab) => {
    persistedActiveTab = next;
    setActiveTabState(next);
    setMountedTabs((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
  }, []);

  const toggleTab = useCallback((target: Exclude<ActiveTab, 'library'>) => {
    setActiveTabState((prev) => {
      const next: ActiveTab = prev === target ? 'library' : target;
      persistedActiveTab = next;
      setMountedTabs((mounted) => (mounted.has(next) ? mounted : new Set([...mounted, next])));
      return next;
    });
  }, []);

  const handleBlacklistChanged = useCallback(() => {
    setBlacklistRefreshToken((n) => n + 1);
  }, []);

  const refreshAll = useCallback(async () => {
    await search.refreshAll(async () => {
      const [statusRes, overviewRes, opsRes] = await Promise.all([
        mediaLibrary.spikeStatus(),
        mediaLibrary.getLibraryOverview(),
        mediaLibrary.getOpsStatus(),
      ]);
      if (statusRes.ok) {
        setStatus(statusRes.value);
      } else {
        search.setLoadError(statusRes.error.message || t('rpcError'));
      }
      if (opsRes.ok) {
        setOpsStatus(opsRes.value);
      }
      if (overviewRes.ok) {
        setOverview(overviewRes.value);
      }
    });
  }, [search.refreshAll, search.setLoadError, mediaLibrary, t]);

  useEffect(() => {
    void refreshAll();
  }, []);

  const handleTagsChanged = useCallback(async () => {
    setTagCatalogRefreshToken((n) => n + 1);
    await search.refreshAfterTagsChanged();
  }, [search.refreshAfterTagsChanged]);

  const handleExternalTagsChanged = useCallback(async () => {
    setTagMgmtRefreshToken((n) => n + 1);
    await handleTagsChanged();
  }, [handleTagsChanged]);

  const handleBackfillApplied = useCallback(() => {
    void Promise.all([
      handleExternalTagsChanged(),
      mediaLibrary.getLibraryOverview().then((ov) => {
        if (ov.ok) setOverview(ov.value);
      }),
    ]);
  }, [handleExternalTagsChanged, mediaLibrary]);

  const handleMediaFileOpSuccess = useCallback(
    async (message: string) => {
      setMediaOpStatus({ ok: true, message });
      const ov = await mediaLibrary.getLibraryOverview();
      if (ov.ok) setOverview(ov.value);
    },
    [mediaLibrary],
  );

  const openBackfillForMedia = useCallback(
    (mediaId: string) => {
      backfillFocusSeqRef.current += 1;
      setBackfillFocusRequest({ mediaId, seq: backfillFocusSeqRef.current });
      selectTab('backfill');
    },
    [selectTab],
  );

  const openTagInManagement = useCallback(
    (tagId: number) => {
      tagMgmtFocusSeqRef.current += 1;
      setTagMgmtFocusRequest({ tagId, seq: tagMgmtFocusSeqRef.current });
      selectTab('tags');
    },
    [selectTab],
  );

  const handleAction = useCallback(
    async (action: 'open' | 'reveal', mediaId: string) => {
      setPendingMediaId(`${action}:${mediaId}`);
      try {
        const res =
          action === 'open'
            ? await mediaLibrary.openMedia(mediaId)
            : await mediaLibrary.revealMedia(mediaId);
        if (res.ok) {
          const actionResult = res.value;
          setLastResult(actionResult);
          if (actionResult.ok) {
            search.updateItemStatus(mediaId, 'indexed');
          } else {
            const mappedStatus = mapErrorCodeToMediaStatus(actionResult.code);
            if (mappedStatus) search.updateItemStatus(mediaId, mappedStatus);
          }
        } else {
          setLastResult({
            ok: false,
            mediaId,
            action,
            code: 'OPENER_FAILED',
            message: res.error.message || t('rpcError'),
            elapsedMs: 0,
          });
        }
      } catch (err) {
        setLastResult({
          ok: false,
          mediaId,
          action,
          code: 'OPENER_FAILED',
          message: err instanceof Error ? err.message : String(err),
          elapsedMs: 0,
        });
      } finally {
        setPendingMediaId(null);
      }
    },
    [mediaLibrary, t, search.updateItemStatus],
  );

  const isDegraded = Boolean(opsStatus?.degradedState.degraded);
  const showDiagnosticsVisible =
    activeTab === 'diagnostics' || (activeTab === 'library' && overview?.counts.mediaFiles === 0);

  useEffect(() => {
    if (!showDiagnosticsVisible) return;
    setMountedTabs((prev) => {
      if (prev.has('diagnostics')) return prev;
      const next = new Set(prev);
      next.add('diagnostics');
      return next;
    });
  }, [showDiagnosticsVisible]);

  return (
    <div className={css.root}>
      <div className={css.header}>
        <div>
          <h2 className={css.heading}>{t('heading')}</h2>
          <p className={css.subtitle}>{t('subtitle')}</p>
        </div>
        <div className={css.headerControls}>
          <div role="tablist" aria-label={t('heading')} className={css.tabBar}>
            <button
              type="button"
              role="tab"
              data-testid="tab-library-btn"
              aria-selected={activeTab === 'library'}
              onClick={() => selectTab('library')}
              className={cx(css.tabBtn, activeTab === 'library' && css.tabBtnActive)}
            >
              {t('tabLibrary')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-ingestion-panel-btn"
              aria-selected={activeTab === 'ingestion'}
              aria-pressed={activeTab === 'ingestion'}
              onClick={() => toggleTab('ingestion')}
              className={cx(css.tabBtn, activeTab === 'ingestion' && css.tabBtnActive)}
            >
              {t('toggleIngestionPanel')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-backfill-panel-btn"
              aria-selected={activeTab === 'backfill'}
              aria-pressed={activeTab === 'backfill'}
              onClick={() => toggleTab('backfill')}
              className={cx(css.tabBtn, activeTab === 'backfill' && css.tabBtnActive)}
            >
              {t('toggleBackfillPanel')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-tag-mgmt-btn"
              aria-selected={activeTab === 'tags'}
              aria-pressed={activeTab === 'tags'}
              onClick={() => toggleTab('tags')}
              className={cx(css.tabBtn, activeTab === 'tags' && css.tabBtnActive)}
            >
              {t('toggleTagMgmt')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-ops-panel-btn"
              aria-selected={activeTab === 'ops'}
              aria-pressed={activeTab === 'ops'}
              onClick={() => toggleTab('ops')}
              className={cx(css.tabBtn, activeTab === 'ops' && css.tabBtnActive)}
            >
              {t('toggleOpsPanel')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-diagnostics-btn"
              aria-selected={activeTab === 'diagnostics'}
              aria-pressed={activeTab === 'diagnostics'}
              onClick={() => toggleTab('diagnostics')}
              className={cx(css.tabBtn, activeTab === 'diagnostics' && css.tabBtnActive)}
            >
              {t('toggleDiagnostics')}
            </button>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshAll()}
            disabled={search.searching}
          >
            {t('refresh')}
          </Button>
        </div>
      </div>

      {isDegraded ? (
        <div role="alert" data-testid="degraded-mode-banner" className={cx(css.banner, css.bannerDanger)}>
          <strong>{t('opsDegradedBanner')}</strong>{' '}
          {opsStatus?.degradedState.reason ? <span>({opsStatus.degradedState.reason})</span> : null}
        </div>
      ) : null}

      {overview ? (
        <div className={css.overviewStrip}>
          <div>
            <strong>{t('indexedSummary')}:</strong>{' '}
            <code data-testid="overview-counts">
              {overview.counts.mediaFiles} files · {overview.counts.tags} tags ·{' '}
              {overview.counts.tagAliases} aliases
            </code>
          </div>
          <div>
            <strong>{t('activeUncRoot')}:</strong> <code>{overview.activeUncRoot}</code>
          </div>
          <div>
            <strong>{t('localDbPath')}:</strong> <code>{overview.databasePath}</code>
          </div>
        </div>
      ) : null}

      {search.loadError ? (
        <div role="alert" data-testid="media-library-error-banner" className={cx(css.banner, css.bannerDanger)}>
          {search.loadError}
        </div>
      ) : null}

      {mediaOpStatus ? (
        <div
          role="status"
          data-testid="media-op-status-banner"
          className={cx(css.banner, mediaOpStatus.ok ? css.bannerSuccess : css.bannerDanger)}
        >
          {mediaOpStatus.message}
        </div>
      ) : null}

      {lastResult ? (
        <section
          data-testid="last-action-banner"
          className={cx(css.banner, css.stackSm, lastResult.ok ? css.bannerSuccess : css.bannerDanger)}
        >
          <div>
            <strong>{t('lastActionHeading')}:</strong>{' '}
            <code>
              [{lastResult.ok ? 'OK' : lastResult.code}] {lastResult.action}({lastResult.mediaId})
            </code>{' '}
            <span>({lastResult.elapsedMs} ms)</span>
          </div>
          {lastResult.resolvedUncPath ? (
            <div>
              <strong>UNC:</strong> <code>{lastResult.resolvedUncPath}</code>
            </div>
          ) : null}
          {!lastResult.ok ? <div>{lastResult.message}</div> : null}
        </section>
      ) : null}

      {mountedTabs.has('diagnostics') || showDiagnosticsVisible ? (
        <DiagnosticsImportDrawer
          t={t}
          mediaLibrary={mediaLibrary}
          hidden={!showDiagnosticsVisible}
          status={status}
          defaultSourcePath={overview?.defaultTagStudioSourcePath ?? ''}
          defaultUncRoot={overview?.activeUncRoot ?? ''}
          pendingMediaId={pendingMediaId}
          onAction={handleAction}
          onImportSuccess={refreshAll}
          onError={search.setLoadError}
        />
      ) : null}

      {mountedTabs.has('ops') && opsStatus ? (
        <OpsDrawer
          t={t}
          mediaLibrary={mediaLibrary}
          opsStatus={opsStatus}
          hidden={activeTab !== 'ops'}
          onOpsStatusChange={setOpsStatus}
        />
      ) : null}

      {mountedTabs.has('ingestion') ? (
        <div hidden={activeTab !== 'ingestion'} className={activeTab !== 'ingestion' ? css.hiddenTab : undefined}>
          <IngestionPanel
            t={t}
            mediaLibrary={mediaLibrary}
            degraded={isDegraded}
            active={activeTab === 'ingestion'}
            topGroups={search.topGroups}
            refreshToken={tagCatalogRefreshToken}
            onCommitted={handleExternalTagsChanged}
            onBlacklistChanged={handleBlacklistChanged}
          />
        </div>
      ) : null}

      {mountedTabs.has('backfill') ? (
        <div hidden={activeTab !== 'backfill'} className={activeTab !== 'backfill' ? css.hiddenTab : undefined}>
          <MetadataBackfillPanel
            t={t}
            mediaLibrary={mediaLibrary}
            degraded={isDegraded}
            focusRequest={backfillFocusRequest}
            topGroups={search.topGroups}
            refreshToken={tagCatalogRefreshToken}
            onApplied={handleBackfillApplied}
            onBlacklistChanged={handleBlacklistChanged}
          />
        </div>
      ) : null}

      {mountedTabs.has('tags') ? (
        <div hidden={activeTab !== 'tags'} className={activeTab !== 'tags' ? css.hiddenTab : undefined}>
          <TagManagementPanel
            t={t}
            mediaLibrary={mediaLibrary}
            onChanged={handleTagsChanged}
            focusRequest={tagMgmtFocusRequest}
            refreshToken={tagMgmtRefreshToken}
            blacklistRefreshToken={blacklistRefreshToken}
            degraded={isDegraded}
            onBlacklistChanged={handleBlacklistChanged}
          />
        </div>
      ) : null}

      <LibrarySearchView
        t={t}
        mediaLibrary={mediaLibrary}
        hidden={activeTab !== 'library'}
        search={search}
        emptyLibrary={overview?.counts.mediaFiles === 0}
        isDegraded={isDegraded}
        pendingMediaId={pendingMediaId}
        tagCatalogRefreshToken={tagCatalogRefreshToken}
        onAction={handleAction}
        onOpenBackfill={openBackfillForMedia}
        onOpenTagManagement={openTagInManagement}
        onExternalTagsChanged={handleExternalTagsChanged}
        onMediaFileOpSuccess={handleMediaFileOpSuccess}
      />
    </div>
  );
}
