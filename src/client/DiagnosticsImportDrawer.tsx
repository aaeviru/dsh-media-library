import { useCallback, useEffect, useState } from 'react';
import type { ImportTagStudioResult, SpikeStatus } from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';

export interface DiagnosticsImportDrawerProps {
  readonly t: (key: MediaLibraryKey) => string;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly hidden: boolean;
  readonly status: SpikeStatus | null;
  readonly defaultSourcePath: string;
  readonly defaultUncRoot: string;
  readonly pendingMediaId: string | null;
  readonly onAction: (action: 'open' | 'reveal', mediaId: string) => void | Promise<void>;
  readonly onImportSuccess: () => Promise<void>;
  readonly onError: (message: string | null) => void;
}

/**
 * TagStudio copy-import form and M1 opener diagnostics drawer.
 */
export function DiagnosticsImportDrawer({
  t,
  mediaLibrary,
  hidden,
  status,
  defaultSourcePath,
  defaultUncRoot,
  pendingMediaId,
  onAction,
  onImportSuccess,
  onError,
}: DiagnosticsImportDrawerProps) {
  const [importSourcePath, setImportSourcePath] = useState(defaultSourcePath);
  const [importUncRoot, setImportUncRoot] = useState(defaultUncRoot);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ImportTagStudioResult | null>(null);

  useEffect(() => {
    if (defaultSourcePath) {
      setImportSourcePath((prev) => prev || defaultSourcePath);
    }
  }, [defaultSourcePath]);

  useEffect(() => {
    if (defaultUncRoot) {
      setImportUncRoot((prev) => prev || defaultUncRoot);
    }
  }, [defaultUncRoot]);

  const handleImportSubmit = useCallback(async () => {
    if (!importSourcePath.trim()) return;
    setImporting(true);
    setImportResult(null);
    onError(null);
    try {
      const res = await mediaLibrary.importTagStudioCopy({
        sourceDbPath: importSourcePath.trim(),
        uncRoot: importUncRoot.trim() || undefined,
      });
      if (res.ok) {
        setImportResult(res.value);
        if (res.value.ok) {
          await onImportSuccess();
        }
      } else {
        onError(res.error.message || t('rpcError'));
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }, [importSourcePath, importUncRoot, mediaLibrary, onError, onImportSuccess, t]);

  return (
    <section
      data-testid="diagnostics-drawer"
      hidden={hidden}
      className={cx(css.panel, hidden && css.hiddenTab)}
    >
      <div className={css.stack}>
        <h3 className={css.sectionTitle}>{t('importHeading')}</h3>
        <div className={css.row}>
          <input
            type="text"
            data-testid="import-source-input"
            value={importSourcePath}
            onChange={(e) => setImportSourcePath(e.target.value)}
            placeholder={t('importSourcePlaceholder')}
            className={cx(css.control, css.controlFlexWide)}
          />
          <input
            type="text"
            data-testid="import-unc-input"
            value={importUncRoot}
            onChange={(e) => setImportUncRoot(e.target.value)}
            placeholder={t('importUncPlaceholder')}
            className={cx(css.control, css.controlFlex)}
          />
          <button
            type="button"
            data-testid="import-submit-btn"
            disabled={importing || !importSourcePath.trim()}
            onClick={() => void handleImportSubmit()}
            className={cx(css.btn, css.btnPrimary)}
          >
            {importing ? t('importingBtn') : t('importBtn')}
          </button>
        </div>
        {importResult ? (
          <div
            data-testid="import-result-banner"
            className={cx(css.banner, importResult.ok ? css.bannerSuccess : css.bannerDanger)}
          >
            {importResult.message}
          </div>
        ) : null}
      </div>

      {status ? (
        <div className={css.stack}>
          <h3 className={css.sectionTitle}>{t('testItemsHeading')}</h3>
          <div className={css.diagGrid}>
            <div>
              <strong>{t('platform')}:</strong> <code>{status.platform}</code>
            </div>
            <div>
              <strong>{t('nodeVersion')}:</strong> <code>{status.nodeVersion}</code>
            </div>
            <div>
              <strong>{t('nodeSqlite')}:</strong>{' '}
              <code>
                {status.nodeSqliteAvailable ? t('statusAvailable') : t('statusMissingDriver')}
              </code>
            </div>
          </div>
          <div className={css.stackSm}>
            {status.items.map((item) => {
              const isOpening = pendingMediaId === `open:${item.mediaId}`;
              const isRevealing = pendingMediaId === `reveal:${item.mediaId}`;
              return (
                <div key={item.mediaId} className={cx(css.panelCompact, css.rowBetween)}>
                  <div>
                    <strong>{item.label}</strong>{' '}
                    <code className={css.muted}>({item.mediaId})</code>
                  </div>
                  <div className={css.rowTight}>
                    <button
                      type="button"
                      disabled={isOpening || isRevealing}
                      onClick={() => void onAction('open', item.mediaId)}
                      className={cx(css.btn, css.btnSm)}
                    >
                      {t('openBtn')}
                    </button>
                    <button
                      type="button"
                      disabled={isOpening || isRevealing}
                      onClick={() => void onAction('reveal', item.mediaId)}
                      className={cx(css.btn, css.btnSm)}
                    >
                      {t('revealBtn')}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
