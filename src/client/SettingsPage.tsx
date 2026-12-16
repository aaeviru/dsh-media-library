import { useEffect, useId, useMemo, useState } from 'react';
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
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
  readonly mediaLibrary?: Pick<MediaLibraryNamespace, 'spikeStatus'>;
}

const groupLabelKey = (group: SettingsFieldGroup): MediaLibraryKey => `settingsGroup_${group}`;
const fieldLabelKey = (key: SettingsFieldKey): MediaLibraryKey => `settingsField_${key}_label`;
const fieldHintKey = (key: SettingsFieldKey): MediaLibraryKey => `settingsField_${key}_hint`;

function resolveValidationMessage(
  key: SettingsFieldKey,
  code: SettingsValidationCode,
  t: Translate,
): string {
  if (code === 'outOfRange') {
    if (key === 'backupRetentionCount') return t('settingsErr_outOfRange_backupRetentionCount');
    if (key === 'preMigrateRetentionCount') return t('settingsErr_outOfRange_preMigrateRetentionCount');
    if (key === 'probeTimeoutMs') return t('settingsErr_outOfRange_probeTimeoutMs');
  }
  return t(`settingsErr_${code}`);
}

export function SettingsPage({ view, form, t, mediaLibrary }: SettingsPageProps) {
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
  const [liveUncRoot, setLiveUncRoot] = useState<string>('');

  useEffect(() => {
    if (touched.size === 0) {
      setDraft(baseline);
    }
  }, [baseline, touched.size]);

  useEffect(() => {
    if (view !== 'summary' || !mediaLibrary) {
      return;
    }
    let cancelled = false;
    void mediaLibrary
      .spikeStatus()
      .then((statusRes) => {
        if (cancelled || !statusRes.ok) return;
        setLiveUncRoot(statusRes.value.activeUncRoot.trim());
      })
      .catch(() => {
        if (!cancelled) setLiveUncRoot('');
      });
    return () => {
      cancelled = true;
    };
  }, [view, mediaLibrary]);

  const errors = useMemo(() => validateSettingsDraft(draft), [draft]);
  const hasErrors = Object.keys(errors).length > 0;
  const pendingOps = useMemo(
    () => buildSettingsMutationOps(draft, baseline, touched, userRecord),
    [draft, baseline, touched, userRecord],
  );

  if (view === 'summary') {
    const formRoot = form?.state.status === 'ready' ? baseline.uncRoot.trim() : '';
    const uncRoot = formRoot || liveUncRoot;
    if (uncRoot) {
      return <span>{t('settingsSummaryWithRoot').replace('{uncRoot}', () => uncRoot)}</span>;
    }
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
              <span className={css.fieldLabel}>{t(fieldLabelKey(field.key))}</span>
              <span id={hintId} className={css.settingsHint}>
                {t(fieldHintKey(field.key))}
              </span>
            </span>
          </label>
        </div>
      );
    }

    const stringValue = String(draft[field.key]);
    const describedBy = errorCode ? `${hintId} ${errorId}` : hintId;
    const isSecret = field.kind === 'secret';
    const isTagList = field.kind === 'tagList';
    const revealed = isSecret && revealedSecrets.has(field.key);
    const inputEl = isTagList ? (
      <textarea
        id={inputId}
        rows={3}
        className={cx(
          css.control,
          css.controlFull,
          css.settingsTextarea,
          Boolean(errorCode) && css.settingsInputError,
        )}
        data-testid={`settings-input-${field.key}`}
        value={stringValue}
        disabled={disabled}
        aria-invalid={errorCode ? 'true' : undefined}
        aria-describedby={describedBy}
        onChange={(event) => updateField(field.key, event.target.value)}
      />
    ) : (
      <input
        id={inputId}
        type={isSecret && !revealed ? 'password' : 'text'}
        autoComplete={isSecret ? 'off' : undefined}
        inputMode={field.kind === 'number' ? 'numeric' : undefined}
        className={cx(
          css.control,
          isSecret ? css.settingsSecretInput : css.controlFull,
          Boolean(errorCode) && css.settingsInputError,
        )}
        data-testid={`settings-input-${field.key}`}
        value={stringValue}
        disabled={disabled}
        aria-invalid={errorCode ? 'true' : undefined}
        aria-describedby={describedBy}
        onChange={(event) => updateField(field.key, event.target.value)}
      />
    );

    return (
      <div key={field.key} className={css.settingsField}>
        <label htmlFor={inputId} className={css.fieldLabel}>
          {t(fieldLabelKey(field.key))}
        </label>
        {isSecret ? (
          <div className={css.settingsSecretRow}>
            {inputEl}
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
        ) : inputEl}
        <p id={hintId} className={css.settingsHint}>
          {t(fieldHintKey(field.key))}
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
            <h3 className={css.sectionTitle}>{t(groupLabelKey(group))}</h3>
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
