import { useEffect, useMemo, useRef, useState } from 'react';
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import type { MediaLibraryKey } from './locales.ts';
import { Button, cx } from './ui/primitives.ts';
import {
  buildSettingsMutationOps,
  isSettingsDraftDirty,
  readSettingsDraft,
  validateSettingsDraft,
  type SettingsDraft,
  type SettingsFieldError,
  type SettingsFieldKey,
  type SettingsValidationErrors,
} from './ui/settings-form-model.ts';
import css from './ui/styles.module.css';

export const MEDIA_LIBRARY_ROW_CONFIG_KEY =
  '@deepseek-ai/dsh-experimental-media-library#media-library';

type Translate = (key: MediaLibraryKey) => string;

export type SettingsPageProps = PluginConfigViewProps & {
  readonly t: Translate;
};

function formatFieldError(error: SettingsFieldError, t: Translate): string {
  switch (error.code) {
    case 'required':
      return t('settingsErrRequired');
    case 'invalidUrl':
      return t('settingsErrInvalidUrl');
    case 'invalidIntRange':
      return error.max !== undefined
        ? `${t('settingsErrRangePrefix')} ${error.min ?? 1} - ${error.max}`
        : `${t('settingsErrRangePrefix')} >= ${error.min ?? 100}`;
  }
}

export function SettingsPage({ view, form, t }: SettingsPageProps) {
  const baseline = useMemo(
    () => readSettingsDraft(form?.state.value),
    [form?.state.value],
  );
  const [draft, setDraft] = useState<SettingsDraft>(() => baseline);
  const [errors, setErrors] = useState<SettingsValidationErrors>({});
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; message: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const syncKey = `${form?.state.status ?? 'none'}:${form?.state.revision ?? 'none'}:${JSON.stringify(baseline)}`;
  const lastSyncKeyRef = useRef<string>(syncKey);
  const preserveDraftRef = useRef<boolean>(false);
  const latestBaselineRef = useRef<SettingsDraft>(baseline);
  latestBaselineRef.current = baseline;

  useEffect(() => {
    if (syncKey !== lastSyncKeyRef.current) {
      lastSyncKeyRef.current = syncKey;
      if (!preserveDraftRef.current) {
        setDraft(baseline);
        setErrors({});
      }
    }
  }, [syncKey, baseline]);

  if (view === 'summary') {
    const unc = typeof form?.state.value?.uncRoot === 'string' ? form.state.value.uncRoot.trim() : '';
    return (
      <span className={css.settingsSummary}>
        {unc ? `${t('settingsSummary')} · ${unc}` : t('settingsSummary')}
      </span>
    );
  }

  if (!form || form.state.status === 'loading') {
    return (
      <div data-testid="media-library-settings-page" className={css.settingsPage}>
        <p className={css.hint}>{t('settingsLoading')}</p>
      </div>
    );
  }

  if (form.state.status === 'unavailable') {
    return (
      <div data-testid="media-library-settings-page" className={css.settingsPage}>
        <p className={css.hint}>{t('settingsUnavailable')}</p>
      </div>
    );
  }

  const readOnly = !form.state.writable;
  const dirty = isSettingsDraftDirty(baseline, draft);
  const controlsDisabled = saving || readOnly;

  const setTextField = <K extends keyof SettingsDraft>(key: K, value: SettingsDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    if (feedback) setFeedback(null);
  };

  const handleCancel = () => {
    setDraft(baseline);
    setErrors({});
    setFeedback(null);
  };

  const handleSave = async () => {
    if (controlsDisabled) return;
    const nextErrors = validateSettingsDraft(draft);
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setFeedback({ tone: 'error', message: t('settingsValidationFailed') });
      return;
    }

    const ops = buildSettingsMutationOps(baseline, draft);
    if (ops.length === 0) {
      setErrors({});
      setFeedback({ tone: 'ok', message: t('settingsSaved') });
      return;
    }

    setSaving(true);
    preserveDraftRef.current = true;
    setErrors({});
    setFeedback(null);
    try {
      const accepted =
        form.state.revision === undefined
          ? await form.mutate(ops)
          : await form.mutate(ops, form.state.revision);
      preserveDraftRef.current = false;
      if (!accepted) {
        setFeedback({ tone: 'error', message: t('settingsSaveFailed') });
        return;
      }
      setDraft(latestBaselineRef.current);
      setFeedback({ tone: 'ok', message: t('settingsSaved') });
    } catch (err) {
      preserveDraftRef.current = false;
      setFeedback({
        tone: 'error',
        message: err instanceof Error && err.message ? err.message : t('settingsSaveFailed'),
      });
    } finally {
      setSaving(false);
    }
  };

  const renderFieldError = (field: SettingsFieldKey) => {
    const err = errors[field];
    if (!err) return null;
    return (
      <span data-testid={`settings-error-${field}`} className={css.settingsFieldError} role="alert">
        {formatFieldError(err, t)}
      </span>
    );
  };

  return (
    <div data-testid="media-library-settings-page" className={css.settingsPage}>
      <div className={css.settingsHeader}>
        <h3 className={css.sectionTitle}>{t('settingsHeading')}</h3>
        <p className={css.hint}>{t('settingsSubtitle')}</p>
        <p className={css.settingsNote}>{t('settingsDataDirNote')}</p>
        {readOnly ? <p className={css.settingsFieldError}>{t('settingsReadOnly')}</p> : null}
      </div>

      <section className={css.settingsSection}>
        <h4 className={css.settingsGroupTitle}>{t('settingsGroupPaths')}</h4>
        <div className={css.settingsGrid}>
          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsUncRootLabel')}</span>
            <input
              type="text"
              data-testid="settings-input-uncRoot"
              className={cx(css.input, errors.uncRoot && css.settingsInputInvalid)}
              value={draft.uncRoot}
              placeholder={t('settingsUncRootPlaceholder')}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('uncRoot', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsUncRootHint')}</span>
            {renderFieldError('uncRoot')}
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsStagingDirLabel')}</span>
            <input
              type="text"
              data-testid="settings-input-stagingDir"
              className={css.input}
              value={draft.stagingDir}
              placeholder={t('settingsStagingDirPlaceholder')}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('stagingDir', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsStagingDirHint')}</span>
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsTargetSubdirLabel')}</span>
            <input
              type="text"
              data-testid="settings-input-ingestionTargetSubdir"
              className={css.input}
              value={draft.ingestionTargetSubdir}
              placeholder={t('settingsTargetSubdirPlaceholder')}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('ingestionTargetSubdir', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsTargetSubdirHint')}</span>
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsTagStudioCopyLabel')}</span>
            <input
              type="text"
              data-testid="settings-input-tagstudioCopyPath"
              className={css.input}
              value={draft.tagstudioCopyPath}
              placeholder={t('settingsTagStudioCopyPlaceholder')}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('tagstudioCopyPath', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsTagStudioCopyHint')}</span>
          </label>

          <label className={css.settingsToggleField}>
            <input
              type="checkbox"
              data-testid="settings-input-ingestionAutoDateSubdir"
              checked={draft.ingestionAutoDateSubdir}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('ingestionAutoDateSubdir', e.target.checked)}
            />
            <span className={css.settingsToggleBody}>
              <span className={css.settingsFieldLabel}>{t('settingsAutoDateSubdirLabel')}</span>
              <span className={css.settingsFieldHint}>{t('settingsAutoDateSubdirHint')}</span>
            </span>
          </label>

          <label className={css.settingsToggleField}>
            <input
              type="checkbox"
              data-testid="settings-input-allowCrossDeviceCopy"
              checked={draft.allowCrossDeviceCopy}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('allowCrossDeviceCopy', e.target.checked)}
            />
            <span className={css.settingsToggleBody}>
              <span className={css.settingsFieldLabel}>{t('settingsAllowCrossDeviceLabel')}</span>
              <span className={css.settingsFieldHint}>{t('settingsAllowCrossDeviceHint')}</span>
            </span>
          </label>
        </div>
      </section>

      <section className={css.settingsSection}>
        <h4 className={css.settingsGroupTitle}>{t('settingsGroupBackup')}</h4>
        <div className={css.settingsGrid}>
          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsNasBackupDirLabel')}</span>
            <input
              type="text"
              data-testid="settings-input-nasBackupDir"
              className={css.input}
              value={draft.nasBackupDir}
              placeholder={t('settingsNasBackupDirPlaceholder')}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('nasBackupDir', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsNasBackupDirHint')}</span>
          </label>

          <label className={css.settingsToggleField}>
            <input
              type="checkbox"
              data-testid="settings-input-autoDailyBackup"
              checked={draft.autoDailyBackup}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('autoDailyBackup', e.target.checked)}
            />
            <span className={css.settingsToggleBody}>
              <span className={css.settingsFieldLabel}>{t('settingsAutoDailyBackupLabel')}</span>
              <span className={css.settingsFieldHint}>{t('settingsAutoDailyBackupHint')}</span>
            </span>
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsBackupRetentionLabel')}</span>
            <input
              type="number"
              min={1}
              max={100}
              step={1}
              data-testid="settings-input-backupRetentionCount"
              className={cx(css.input, errors.backupRetentionCount && css.settingsInputInvalid)}
              value={draft.backupRetentionCount}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('backupRetentionCount', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsBackupRetentionHint')}</span>
            {renderFieldError('backupRetentionCount')}
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsPreMigrateRetentionLabel')}</span>
            <input
              type="number"
              min={1}
              max={50}
              step={1}
              data-testid="settings-input-preMigrateRetentionCount"
              className={cx(css.input, errors.preMigrateRetentionCount && css.settingsInputInvalid)}
              value={draft.preMigrateRetentionCount}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('preMigrateRetentionCount', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsPreMigrateRetentionHint')}</span>
            {renderFieldError('preMigrateRetentionCount')}
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsProbeTimeoutLabel')}</span>
            <input
              type="number"
              min={100}
              step={100}
              data-testid="settings-input-probeTimeoutMs"
              className={cx(css.input, errors.probeTimeoutMs && css.settingsInputInvalid)}
              value={draft.probeTimeoutMs}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('probeTimeoutMs', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsProbeTimeoutHint')}</span>
            {renderFieldError('probeTimeoutMs')}
          </label>
        </div>
      </section>

      <section className={css.settingsSection}>
        <h4 className={css.settingsGroupTitle}>{t('settingsGroupMetadata')}</h4>
        <div className={css.settingsGrid}>
          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsCmadbUrlLabel')}</span>
            <input
              type="url"
              data-testid="settings-input-cmadbBaseUrl"
              className={cx(css.input, errors.cmadbBaseUrl && css.settingsInputInvalid)}
              value={draft.cmadbBaseUrl}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('cmadbBaseUrl', e.target.value)}
            />
            {renderFieldError('cmadbBaseUrl')}
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsPpvdbUrlLabel')}</span>
            <input
              type="url"
              data-testid="settings-input-ppvdbBaseUrl"
              className={cx(css.input, errors.ppvdbBaseUrl && css.settingsInputInvalid)}
              value={draft.ppvdbBaseUrl}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('ppvdbBaseUrl', e.target.value)}
            />
            {renderFieldError('ppvdbBaseUrl')}
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsAvWikiUrlLabel')}</span>
            <input
              type="url"
              data-testid="settings-input-avWikiBaseUrl"
              className={cx(css.input, errors.avWikiBaseUrl && css.settingsInputInvalid)}
              value={draft.avWikiBaseUrl}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('avWikiBaseUrl', e.target.value)}
            />
            {renderFieldError('avWikiBaseUrl')}
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsCmadbCookieLabel')}</span>
            <input
              type="password"
              autoComplete="off"
              data-testid="settings-input-cmadbCookie"
              className={css.input}
              value={draft.cmadbCookie}
              placeholder={t('settingsCookiePlaceholder')}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('cmadbCookie', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsCookieHint')}</span>
          </label>

          <label className={css.settingsField}>
            <span className={css.settingsFieldLabel}>{t('settingsPpvdbCookieLabel')}</span>
            <input
              type="password"
              autoComplete="off"
              data-testid="settings-input-ppvdbCookie"
              className={css.input}
              value={draft.ppvdbCookie}
              placeholder={t('settingsCookiePlaceholder')}
              disabled={controlsDisabled}
              onChange={(e) => setTextField('ppvdbCookie', e.target.value)}
            />
            <span className={css.settingsFieldHint}>{t('settingsCookieHint')}</span>
          </label>
        </div>
      </section>

      <div className={css.settingsFooter}>
        <div className={css.settingsActions}>
          <Button
            variant="primary"
            data-testid="settings-save-btn"
            disabled={controlsDisabled || !dirty}
            onClick={() => void handleSave()}
          >
            {saving ? t('settingsSavingBtn') : t('settingsSaveBtn')}
          </Button>
          <Button
            variant="outline"
            data-testid="settings-cancel-btn"
            disabled={controlsDisabled || !dirty}
            onClick={handleCancel}
          >
            {t('settingsCancelBtn')}
          </Button>
        </div>
        {feedback ? (
          <span
            data-testid="settings-feedback"
            role={feedback.tone === 'error' ? 'alert' : 'status'}
            className={cx(
              css.settingsFeedback,
              feedback.tone === 'ok' ? css.settingsFeedbackOk : css.settingsFeedbackErr,
            )}
          >
            {feedback.message}
          </span>
        ) : null}
      </div>
    </div>
  );
}
