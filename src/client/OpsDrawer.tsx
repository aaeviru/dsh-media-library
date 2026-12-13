import { useCallback, useState } from 'react';
import type { CreateBackupResult, MappingReportFormat, OpsStatus } from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';

export interface OpsDrawerProps {
  readonly t: (key: MediaLibraryKey) => string;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly opsStatus: OpsStatus;
  readonly hidden: boolean;
  readonly onOpsStatusChange: (next: OpsStatus) => void;
}

/**
 * Backup, retention status, and JSON/CSV mapping export drawer (Issue #6).
 */
export function OpsDrawer({
  t,
  mediaLibrary,
  opsStatus,
  hidden,
  onOpsStatusChange,
}: OpsDrawerProps) {
  const [backingUp, setBackingUp] = useState(false);
  const [backupResult, setBackupResult] = useState<CreateBackupResult | null>(null);
  const [exportingFormat, setExportingFormat] = useState<MappingReportFormat | null>(null);
  const [exportInfo, setExportInfo] = useState<string | null>(null);

  const handleCreateBackup = useCallback(async () => {
    setBackingUp(true);
    setBackupResult(null);
    try {
      const res = await mediaLibrary.createBackup({ reason: 'manual' });
      if (res.ok) {
        setBackupResult(res.value);
        const opsRes = await mediaLibrary.getOpsStatus();
        if (opsRes.ok) onOpsStatusChange(opsRes.value);
      } else {
        setBackupResult({ ok: false, error: res.error.message || t('rpcError') });
      }
    } catch (err) {
      setBackupResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setBackingUp(false);
    }
  }, [mediaLibrary, onOpsStatusChange, t]);

  const handleExportReport = useCallback(
    async (format: MappingReportFormat) => {
      setExportingFormat(format);
      setExportInfo(null);
      try {
        const res = await mediaLibrary.exportMappingReport({ format });
        if (!res.ok) {
          setExportInfo(res.error.message || t('rpcError'));
          return;
        }
        const val = res.value;
        if (!val.ok) {
          setExportInfo(val.error ?? 'Export failed');
          return;
        }
        const blob = new Blob([val.content], { type: val.mimeType });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = val.filename;
        anchor.click();
        URL.revokeObjectURL(url);
        setExportInfo(`${val.filename} (${val.rowCount} rows · sha256:${val.sha256.slice(0, 12)})`);
      } catch (err) {
        setExportInfo(err instanceof Error ? err.message : String(err));
      } finally {
        setExportingFormat(null);
      }
    },
    [mediaLibrary, t],
  );

  return (
    <section
      data-testid="ops-panel"
      hidden={hidden}
      className={cx(css.panel, hidden && css.hiddenTab)}
    >
      <div className={css.rowBetween}>
        <strong className={css.sectionTitle}>{t('opsHeading')}</strong>
        <div className={css.row}>
          <button
            type="button"
            data-testid="create-backup-btn"
            disabled={backingUp}
            onClick={() => void handleCreateBackup()}
            className={cx(css.btn, css.btnPrimary)}
          >
            {backingUp ? t('opsCreatingBackup') : t('opsCreateBackupBtn')}
          </button>
          <button
            type="button"
            data-testid="export-json-btn"
            disabled={exportingFormat !== null}
            onClick={() => void handleExportReport('json')}
            className={css.btn}
          >
            {exportingFormat === 'json' ? t('opsExporting') : t('opsExportJsonBtn')}
          </button>
          <button
            type="button"
            data-testid="export-csv-btn"
            disabled={exportingFormat !== null}
            onClick={() => void handleExportReport('csv')}
            className={css.btn}
          >
            {exportingFormat === 'csv' ? t('opsExporting') : t('opsExportCsvBtn')}
          </button>
        </div>
      </div>

      <div className={cx(css.row, css.muted)}>
        <span>
          <strong>{t('opsRetentionLabel')}</strong> {opsStatus.dailyRetentionCount} /{' '}
          {opsStatus.preMigrateRetentionCount}
        </span>
        <span>
          <strong>{t('opsNasDirLabel')}</strong> <code>{opsStatus.nasBackupDir ?? '—'}</code>
        </span>
        <span>
          <strong>Backup Dir:</strong> <code>{opsStatus.backupDir}</code>
        </span>
      </div>

      {backupResult ? (
        <div
          role="status"
          data-testid="backup-result-banner"
          className={cx(css.banner, backupResult.ok ? css.bannerSuccess : css.bannerDanger)}
        >
          {backupResult.ok
            ? `Backup OK: ${backupResult.backupPath} (sha256:${backupResult.sha256?.slice(0, 12)}, pruned:${backupResult.prunedCount ?? 0})${backupResult.nasCopyWarning ? ` · ${backupResult.nasCopyWarning}` : ''}`
            : `Backup failed: ${backupResult.error}`}
        </div>
      ) : null}

      {exportInfo ? (
        <div role="status" data-testid="export-result-banner" className={css.banner}>
          {exportInfo}
        </div>
      ) : null}

      <div>
        <strong>
          {t('opsBackupsHeading')} ({opsStatus.backups.length}):
        </strong>
        {opsStatus.backups.length === 0 ? (
          <div className={css.muted}>{t('opsNoBackups')}</div>
        ) : (
          <ul data-testid="ops-backup-list" className={css.backupList}>
            {opsStatus.backups.slice(0, 10).map((b) => (
              <li key={b.path}>
                <code>{b.filename}</code> ({b.kind}, {Math.round(b.size / 1024)} KB)
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
