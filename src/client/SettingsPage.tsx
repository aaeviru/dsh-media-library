import { useEffect, useId, useMemo, useState } from 'react';
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import type { MediaLibraryKey } from './locales.ts';
import { Button, cx } from './ui/primitives.ts';
import {
  SETTINGS_FIELDS,
  SETTINGS_GROUPS,
  asSettingsRecord,
  buildSettingsMutationOps,
  readSettingsDraft,
  validateSettingsDraft,
  type SettingsDraft,
  type SettingsFieldDescriptor,
  type SettingsFieldGroup,
  type SettingsFieldKey,
  type SettingsValidationCode,
} from './ui/settings-model.ts';
import css from './ui/styles.module.css';

type Translate = (key: MediaLibraryKey) => string;

interface SettingsPageProps extends PluginConfigViewProps {
  readonly t: Translate;
}

const GROUP_LABEL_KEY: Record<SettingsFieldGroup, MediaLibraryKey> = {
  pathsIngestion: 'settingsGroup_pathsIngestion',
  metadata: 'settingsGroup_metadata',
  backupProbe: 'settingsGroup_backupProbe',
};

const FIELD_LABEL_KEY: Record<SettingsFieldKey, MediaLibraryKey> = {
  uncRoot: 'settingsField_uncRoot_label',
  stagingDir: 'settingsField_stagingDir_label',
  ingestionTargetSubdir: 'settingsField_ingestionTargetSubdir_label',
  ingestionAutoDateSubdir: 'settingsField_ingestionAutoDateSubdir_label',
  allowCrossDeviceCopy: 'settingsField_allowCrossDeviceCopy_label',
  nasBackupDir: 'settingsField_nasBackupDir_label',
  tagstudioCopyPath: 'settingsField_tagstudioCopyPath_label',
  cmadbBaseUrl: 'settingsField_cmadbBaseUrl_label',
  ppvdbBaseUrl: 'settingsField_ppvdbBaseUrl_label',
  avWikiBaseUrl: 'settingsField_avWikiBaseUrl_label',
  cmadbCookie: 'settingsField_cmadbCookie_label',
  ppvdbCookie: 'settingsField_ppvdbCookie_label',
  autoDailyBackup: 'settingsField_autoDailyBackup_label',
  backupRetentionCount: 'settingsField_backupRetentionCount_label',
  preMigrateRetentionCount: 'settingsField_preMigrateRetentionCount_label',
  probeTimeoutMs: 'settingsField_probeTimeoutMs_label',
};

const FIELD_HINT_KEY: Record<SettingsFieldKey, MediaLibraryKey> = {
  uncRoot: 'settingsField_uncRoot_hint',
  stagingDir: 'settingsField_stagingDir_hint',
  ingestionTargetSubdir: 'settingsField_ingestionTargetSubdir_hint',
  ingestionAutoDateSubdir: 'settingsField_ingestionAutoDateSubdir_hint',
  allowCrossDeviceCopy: 'settingsField_allowCrossDeviceCopy_hint',
  nasBackupDir: 'settingsField_nasBackupDir_hint',
  tagstudioCopyPath: 'settingsField_tagstudioCopyPath_hint',
  cmadbBaseUrl: 'settingsField_cmadbBaseUrl_hint',
  ppvdbBaseUrl: 'settingsField_ppvdbBaseUrl_hint',
  avWikiBaseUrl: 'settingsField_avWikiBaseUrl_hint',
  cmadbCookie: 'settingsField_cmadbCookie_hint',
  ppvdbCookie: 'settingsField_ppvdbCookie_hint',
  autoDailyBackup: 'settingsField_autoDailyBackup_hint',
  backupRetentionCount: 'settingsField_backupRetentionCount_hint',
  preMigrateRetentionCount: 'settingsField_preMigrateRetentionCount_hint',
  probeTimeoutMs: 'settingsField_probeTimeoutMs_hint',
};

function resolveValidationMessage(
  key: SettingsFieldKey,
  code: SettingsValidationCode,
  t: Translate,
): string {
  if (code === 'outOfRange') {
    if (key === 'backupRetentionCount') return t('settingsErr_outOfRange_backupRetentionCount');
    if (key === 'preMigrateRetentionCount') return t('settingsErr_outOfRange_preMigrateRetentionCount');
    if (key === 'probeTimeoutMs') return t('settingsErr_outOfRange_probeTimeoutMs');
    return t('settingsErr_outOfRange');
  }
  if (code === 'required') return t('settingsErr_required');
  if (code === 'invalidUrlProtocol') return t('settingsErr_invalidUrlProtocol');
  if (code === 'invalidUrlCredentials') return t('settingsErr_invalidUrlCredentials');
  if (code === 'invalidInteger') return t('settingsErr_invalidInteger');
  return t('settingsErr_invalidUrl');
}

export function SettingsPage({ view, form, t }: SettingsPageProps) {
  const idPrefix = useId();
  const valueRecord = form?.state.value;
  const baseRecord = useMemo(() => asSettingsRecord(form?.state.base), [form?.state.base]);
  const userRecord = useMemo(() => asSettingsRecord(form?.state.user), [form?.state.user]);

  const baseline = useMemo(
    () => readSettingsDraft(valueRecord, baseRecord),
    [valueRecord, baseRecord],
  );

  const [draft, setDraft] = useState<SettingsDraft>(() => baseline);
  const [touched, setTouched] = useState<ReadonlySet<SettingsFieldKey>>(() => new Set());
  const [revealedSecrets, setRevealedSecrets] = useState<ReadonlySet<SettingsFieldKey>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<{ readonly text: string; readonly error: boolean }>();

  useEffect(() => {
    if (touched.size === 0) {
      setDraft(baseline);
    }
  }, [baseline, touched.size]);

  const errors = useMemo(() => validateSettingsDraft(draft), [draft]);
  const hasErrors = Object.keys(errors).length > 0;
  const pendingOps = useMemo(
    () => buildSettingsMutationOps(draft, baseline, touched, userRecord),
    [draft, baseline, touched, userRecord],
  );

  if (view === 'summary') {
    return <span>{t('settingsSummary')}</span>;
  }

  if (!form || form.state.status === 'unavailable') {
    return (
      <p role="status" data-testid="settings-status-banner" className={css.banner}>
        {t('settingsUnavailable')}
      </p>
    );
  }

  if (form.state.status === 'loading') {
    return (
      <p role="status" data-testid="settings-status-banner" className={css.banner}>
        {t('settingsLoading')}
      </p>
    );
  }

  const editable = form.state.status === 'ready' && form.state.writable;

  function updateField(key: SettingsFieldKey, nextValue: string | boolean): void {
    setTouched((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setDraft((prev) => ({ ...prev, [key]: nextValue }) as SettingsDraft);
    setBanner(undefined);
  }

  function toggleSecretVisibility(key: SettingsFieldKey): void {
    setRevealedSecrets((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  async function handleSave(): Promise<void> {
    if (!form || !editable || saving || hasErrors || pendingOps.length === 0) {
      return;
    }
    setSaving(true);
    setBanner(undefined);
    try {
      const accepted = await form.mutate(pendingOps, form.state.revision);
      if (accepted) {
        setTouched(new Set());
        setBanner({ text: t('settingsSaved'), error: false });
      } else {
        setBanner({ text: t('settingsSaveFailed'), error: true });
      }
    } catch {
      setBanner({ text: t('settingsSaveFailed'), error: true });
    } finally {
      setSaving(false);
    }
  }

  function handleCancel(): void {
    if (saving) return;
    setTouched(new Set());
    setDraft(baseline);
    setBanner(undefined);
  }

  function renderField(field: SettingsFieldDescriptor) {
    const inputId = `${idPrefix}-${field.key}`;
    const hintId = `${idPrefix}-${field.key}-hint`;
    const errorId = `${idPrefix}-${field.key}-error`;
    const errorCode = errors[field.key];
    const disabled = !editable || saving;

    if (field.kind === 'boolean') {
      const checked = Boolean(draft[field.key]);
      return (
        <div key={field.key} className={css.settingsField}>
          <label
            htmlFor={inputId}
            className={cx(css.settingsCheckboxRow, disabled && css.settingsCheckboxRowDisabled)}
          >
            <input
              id={inputId}
              type="checkbox"
              className={css.settingsCheckboxInput}
              data-testid={`settings-input-${field.key}`}
              checked={checked}
              disabled={disabled}
              aria-describedby={hintId}
              onChange={(event) => updateField(field.key, event.target.checked)}
            />
            <span className={css.settingsCheckboxBody}>
              <span className={css.fieldLabel}>{t(FIELD_LABEL_KEY[field.key])}</span>
              <span id={hintId} className={css.settingsHint}>
                {t(FIELD_HINT_KEY[field.key])}
              </span>
            </span>
          </label>
        </div>
      );
    }

    const stringValue = String(draft[field.key]);
    const describedBy = errorCode ? `${hintId} ${errorId}` : hintId;

    if (field.kind === 'password') {
      const revealed = revealedSecrets.has(field.key);
      return (
        <div key={field.key} className={css.settingsField}>
          <label htmlFor={inputId} className={css.fieldLabel}>
            {t(FIELD_LABEL_KEY[field.key])}
          </label>
          <div className={css.settingsSecretRow}>
            <input
              id={inputId}
              type={revealed ? 'text' : 'password'}
              autoComplete="off"
              className={cx(css.control, css.settingsSecretInput, Boolean(errorCode) && css.settingsInputError)}
              data-testid={`settings-input-${field.key}`}
              value={stringValue}
              disabled={disabled}
              aria-invalid={errorCode ? 'true' : undefined}
              aria-describedby={describedBy}
              onChange={(event) => updateField(field.key, event.target.value)}
            />
            <button
              type="button"
              className={cx(css.btn, css.btnSm)}
              data-testid={`settings-toggle-secret-${field.key}`}
              disabled={saving}
              onClick={() => toggleSecretVisibility(field.key)}
            >
              {t(revealed ? 'settingsHideSecret' : 'settingsRevealSecret')}
            </button>
          </div>
          <p id={hintId} className={css.settingsHint}>
            {t(FIELD_HINT_KEY[field.key])}
          </p>
          {errorCode ? (
            <p id={errorId} role="alert" data-testid={`settings-error-${field.key}`} className={css.settingsError}>
              {resolveValidationMessage(field.key, errorCode, t)}
            </p>
          ) : null}
        </div>
      );
    }

    return (
      <div key={field.key} className={css.settingsField}>
        <label htmlFor={inputId} className={css.fieldLabel}>
          {t(FIELD_LABEL_KEY[field.key])}
        </label>
        <input
          id={inputId}
          type="text"
          inputMode={field.kind === 'number' ? 'numeric' : undefined}
          className={cx(css.control, css.controlFull, Boolean(errorCode) && css.settingsInputError)}
          data-testid={`settings-input-${field.key}`}
          value={stringValue}
          disabled={disabled}
          aria-invalid={errorCode ? 'true' : undefined}
          aria-describedby={describedBy}
          onChange={(event) => updateField(field.key, event.target.value)}
        />
        <p id={hintId} className={css.settingsHint}>
          {t(FIELD_HINT_KEY[field.key])}
        </p>
        {errorCode ? (
          <p id={errorId} role="alert" data-testid={`settings-error-${field.key}`} className={css.settingsError}>
            {resolveValidationMessage(field.key, errorCode, t)}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <section data-testid="media-library-settings-page" className={css.settingsPage}>
      <div className={css.settingsHeader}>
        <h2 className={css.sectionTitle}>{t('settingsHeading')}</h2>
        <p className={css.subtitle}>{t('settingsSubtitle')}</p>
        <p className={css.settingsHint}>{t('settingsDataDirNote')}</p>
      </div>

      {!editable ? (
        <p role="status" className={cx(css.banner, css.bannerWarn)}>
          {t('settingsReadOnly')}
        </p>
      ) : null}

      {SETTINGS_GROUPS.map((group) => {
        const groupFields = SETTINGS_FIELDS.filter((field) => field.group === group);
        return (
          <section
            key={group}
            data-testid={`settings-group-${group}`}
            className={css.settingsGroup}
          >
            <h3 className={css.sectionTitle}>{t(GROUP_LABEL_KEY[group])}</h3>
            <div className={css.settingsFieldGrid}>
              {groupFields.map((field) => renderField(field))}
            </div>
          </section>
        );
      })}

      <div className={css.settingsActions}>
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-testid="settings-save-btn"
          disabled={!editable || saving || hasErrors || pendingOps.length === 0}
          onClick={() => void handleSave()}
        >
          {t(saving ? 'settingsSavingBtn' : 'settingsSaveBtn')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="settings-cancel-btn"
          disabled={saving || (touched.size === 0 && banner === undefined)}
          onClick={handleCancel}
        >
          {t('settingsCancelBtn')}
        </Button>
      </div>

      {banner ? (
        <p
          role={banner.error ? 'alert' : 'status'}
          data-testid="settings-status-banner"
          className={cx(css.banner, banner.error ? css.bannerDanger : css.bannerSuccess)}
        >
          {banner.text}
        </p>
      ) : null}
    </section>
  );
}
