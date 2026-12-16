// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client';
import { SettingsPage } from '../../src/client/SettingsPage.tsx';
import { en, type MediaLibraryKey } from '../../src/client/locales.ts';
import { SETTINGS_FIELDS } from '../../src/client/ui/settings-model.ts';

const t = (key: MediaLibraryKey): string => en[key];

const DEFAULT_VALUES: Record<string, unknown> = {
  uncRoot: '\\\\NAS\\MediaLibrary',
  stagingDir: '',
  ingestionTargetSubdir: 'ingested',
  ingestionAutoDateSubdir: true,
  allowCrossDeviceCopy: false,
  nasBackupDir: '',
  tagstudioCopyPath: '',
  cmadbBaseUrl: 'https://fc2cmadb.com',
  ppvdbBaseUrl: 'https://fc2ppvdb.com',
  avWikiBaseUrl: 'https://av-wiki.net',
  cmadbCookie: '',
  ppvdbCookie: '',
  fc2DefaultTags: '',
  avWikiDefaultTags: '',
  metadataTagBlacklist: '',
  autoDailyBackup: true,
  backupRetentionCount: 14,
  preMigrateRetentionCount: 5,
  probeTimeoutMs: 5000,
};

function makeForm(overrides?: {
  status?: 'loading' | 'ready' | 'unavailable';
  value?: Record<string, unknown> | undefined;
  base?: unknown;
  user?: unknown;
  revision?: number | undefined;
  writable?: boolean;
  mutate?: ConfigPageForm['mutate'];
}): {
  form: ConfigPageForm;
  mutate: ReturnType<typeof vi.fn<ConfigPageForm['mutate']>>;
} {
  const mutate = vi.fn<ConfigPageForm['mutate']>(overrides?.mutate ?? (async () => true));
  const status = overrides?.status ?? 'ready';
  const form: ConfigPageForm = {
    state: {
      status,
      value: overrides && 'value' in overrides ? overrides.value : { ...DEFAULT_VALUES },
      base: overrides && 'base' in overrides ? overrides.base : { ...DEFAULT_VALUES },
      user: overrides && 'user' in overrides ? overrides.user : {},
      revision: overrides && 'revision' in overrides ? overrides.revision : 7,
      writable: overrides?.writable ?? true,
    },
    mutate,
  };
  return { form, mutate };
}

afterEach(() => {
  cleanup();
});

describe('SettingsPage component', () => {
  it('renders live uncRoot in summary via read-only spikeStatus when Plugins row omits form', async () => {
    const spikeStatus = vi.fn(async () => ({
      ok: true as const,
      value: { activeUncRoot: '//SynologyNAS/MediaLibrary' } as never,
    }));
    const { rerender } = render(
      <SettingsPage view="summary" t={t} mediaLibrary={{ spikeStatus }} />,
    );
    await waitFor(() => {
      expect(
        screen.getByText(en.settingsSummaryWithRoot.replace('{uncRoot}', '//SynologyNAS/MediaLibrary')),
      ).toBeTruthy();
    });
    expect(spikeStatus).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: en.settingsSaveBtn })).toBeNull();

    const failingSpike = vi.fn(async () => {
      throw new Error('offline');
    });
    rerender(<SettingsPage view="summary" t={t} mediaLibrary={{ spikeStatus: failingSpike }} />);
    await waitFor(() => {
      expect(screen.getByText(en.settingsSummary)).toBeTruthy();
    });
  });

  it('renders live uncRoot in summary when form is ready and falls back safely otherwise', () => {
    const { rerender } = render(<SettingsPage view="summary" t={t} />);
    expect(screen.getByText(en.settingsSummary)).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.settingsSaveBtn })).toBeNull();

    const loading = makeForm({ status: 'loading', value: undefined });
    rerender(<SettingsPage view="summary" form={loading.form} t={t} />);
    expect(screen.getByText(en.settingsSummary)).toBeTruthy();

    const unavailable = makeForm({ status: 'unavailable', value: undefined });
    rerender(<SettingsPage view="summary" form={unavailable.form} t={t} />);
    expect(screen.getByText(en.settingsSummary)).toBeTruthy();

    const emptyRoot = makeForm({
      status: 'ready',
      value: { ...DEFAULT_VALUES, uncRoot: '   ' },
      base: { ...DEFAULT_VALUES, uncRoot: '' },
    });
    rerender(<SettingsPage view="summary" form={emptyRoot.form} t={t} />);
    expect(screen.getByText(en.settingsSummary)).toBeTruthy();

    const ready = makeForm({
      status: 'ready',
      value: { ...DEFAULT_VALUES, uncRoot: '//SynologyNAS/MediaLibrary' },
    });
    rerender(<SettingsPage view="summary" form={ready.form} t={t} />);
    expect(
      screen.getByText(en.settingsSummaryWithRoot.replace('{uncRoot}', '//SynologyNAS/MediaLibrary')),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: en.settingsSaveBtn })).toBeNull();
  });

  it('renders loading, unavailable, and read-only states accurately', () => {
    const loading = makeForm({ status: 'loading', value: undefined });
    const { rerender } = render(<SettingsPage view="page" form={loading.form} t={t} />);
    expect(screen.getByRole('status').textContent).toBe(en.settingsLoading);

    const unavailable = makeForm({ status: 'unavailable', value: undefined });
    rerender(<SettingsPage view="page" form={unavailable.form} t={t} />);
    expect(screen.getByRole('status').textContent).toBe(en.settingsUnavailable);

    rerender(<SettingsPage view="page" t={t} />);
    expect(screen.getByRole('status').textContent).toBe(en.settingsUnavailable);

    const readOnly = makeForm({ writable: false });
    rerender(<SettingsPage view="page" form={readOnly.form} t={t} />);
    expect(screen.getByRole('status').textContent).toBe(en.settingsReadOnly);
    expect((screen.getByLabelText(en.settingsField_uncRoot_label) as HTMLInputElement).disabled).toBe(true);
    expect(
      (screen.getByLabelText(en.settingsField_autoDailyBackup_label, { exact: false }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect((screen.getByRole('button', { name: en.settingsSaveBtn }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders all 3 groups and 19 fields, omits dataDir, uses zero <select>, renders tagList textareas, and toggles secret masking', () => {
    const { form } = makeForm({
      value: { ...DEFAULT_VALUES, cmadbCookie: 'secret=abc', ppvdbCookie: 'token=xyz' },
    });
    const { container } = render(<SettingsPage view="page" form={form} t={t} />);

    expect(screen.getByRole('heading', { name: en.settingsGroup_pathsIngestion })).toBeTruthy();
    expect(screen.getByRole('heading', { name: en.settingsGroup_metadata })).toBeTruthy();
    expect(screen.getByRole('heading', { name: en.settingsGroup_backupProbe })).toBeTruthy();

    for (const field of SETTINGS_FIELDS) {
      const label = en[`settingsField_${field.key}_label` as MediaLibraryKey];
      expect(screen.getByLabelText(label, { exact: field.kind !== 'boolean' })).toBeTruthy();
    }
    expect(SETTINGS_FIELDS).toHaveLength(19);
    expect(container.querySelector('[data-testid="settings-input-dataDir"]')).toBeNull();
    expect(container.querySelectorAll('select')).toHaveLength(0);
    expect(screen.getByLabelText(en.settingsField_fc2DefaultTags_label).tagName).toBe('TEXTAREA');
    expect(screen.getByLabelText(en.settingsField_avWikiDefaultTags_label).tagName).toBe('TEXTAREA');
    expect(screen.getByLabelText(en.settingsField_metadataTagBlacklist_label).tagName).toBe('TEXTAREA');

    const cmadbCookie = screen.getByLabelText(en.settingsField_cmadbCookie_label) as HTMLInputElement;
    const ppvdbCookie = screen.getByLabelText(en.settingsField_ppvdbCookie_label) as HTMLInputElement;
    expect(cmadbCookie.type).toBe('password');
    expect(ppvdbCookie.type).toBe('password');

    const toggleButtons = screen.getAllByRole('button', { name: en.settingsRevealSecret });
    expect(toggleButtons).toHaveLength(2);

    fireEvent.click(toggleButtons[0]!);
    expect(cmadbCookie.type).toBe('text');
    expect(ppvdbCookie.type).toBe('password');

    fireEvent.click(screen.getByRole('button', { name: en.settingsHideSecret }));
    expect(cmadbCookie.type).toBe('password');
  });

  it('shows inline role="alert" validation errors and disables Save for invalid inputs', () => {
    const { form } = makeForm();
    render(<SettingsPage view="page" form={form} t={t} />);

    const saveBtn = screen.getByRole('button', { name: en.settingsSaveBtn }) as HTMLButtonElement;
    const uncInput = screen.getByLabelText(en.settingsField_uncRoot_label);
    const subdirInput = screen.getByLabelText(en.settingsField_ingestionTargetSubdir_label);
    const urlInput = screen.getByLabelText(en.settingsField_cmadbBaseUrl_label);
    const retentionInput = screen.getByLabelText(en.settingsField_backupRetentionCount_label);

    fireEvent.change(uncInput, { target: { value: '   ' } });
    expect(screen.getByRole('alert').textContent).toBe(en.settingsErr_required);
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(uncInput, { target: { value: 'Z:\\Media' } });
    expect(screen.getByRole('alert').textContent).toBe(en.settingsErr_invalidUncRoot);
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(uncInput, { target: { value: '\\\\NAS\\MediaLibrary' } });
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(subdirInput, { target: { value: '../escape' } });
    expect(screen.getByRole('alert').textContent).toBe(en.settingsErr_invalidTargetSubdir);
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(subdirInput, { target: { value: 'ingested' } });
    fireEvent.change(urlInput, { target: { value: 'https:bad.example' } });
    expect(screen.getByRole('alert').textContent).toBe(en.settingsErr_invalidUrlProtocol);
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(urlInput, { target: { value: 'https://fc2cmadb.com' } });
    fireEvent.change(retentionInput, { target: { value: '101' } });
    expect(screen.getByRole('alert').textContent).toBe(en.settingsErr_outOfRange_backupRetentionCount);
    expect(saveBtn.disabled).toBe(true);

    fireEvent.change(retentionInput, { target: { value: '14' } });
    const fc2TagsInput = screen.getByLabelText(en.settingsField_fc2DefaultTags_label);
    fireEvent.change(fc2TagsInput, { target: { value: 'x'.repeat(201) } });
    expect(screen.getByRole('alert').textContent).toBe(en.settingsErr_tagTooLong);
    expect(saveBtn.disabled).toBe(true);
  });

  it('normalizes config paths on Save and emits incremental set/unset ops only for changed touched fields', async () => {
    const initialValues = {
      ...DEFAULT_VALUES,
      cmadbCookie: 'old-token',
      avWikiBaseUrl: 'https://mirror.av-wiki.example',
    };
    const { form, mutate } = makeForm({
      value: initialValues,
      base: DEFAULT_VALUES,
      user: { cmadbCookie: 'old-token', avWikiBaseUrl: 'https://mirror.av-wiki.example' },
      revision: 42,
    });
    render(<SettingsPage view="page" form={form} t={t} />);

    fireEvent.change(screen.getByLabelText(en.settingsField_uncRoot_label), {
      target: { value: '  \\\\NAS\\Updated\\  ' },
    });
    fireEvent.change(screen.getByLabelText(en.settingsField_stagingDir_label), {
      target: { value: '  \\\\NAS\\Staging  ' },
    });
    fireEvent.change(screen.getByLabelText(en.settingsField_ingestionTargetSubdir_label), {
      target: { value: ' Library/ Month ' },
    });
    fireEvent.change(screen.getByLabelText(en.settingsField_cmadbCookie_label), {
      target: { value: '   ' },
    });
    fireEvent.change(screen.getByLabelText(en.settingsField_avWikiBaseUrl_label), {
      target: { value: '' },
    });
    fireEvent.change(screen.getByLabelText(en.settingsField_probeTimeoutMs_label), {
      target: { value: ' 5000 ' },
    });

    const saveBtn = screen.getByRole('button', { name: en.settingsSaveBtn }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe(en.settingsSaved);
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledWith(
      [
        { op: 'set', path: ['uncRoot'], value: '//NAS/Updated' },
        { op: 'set', path: ['stagingDir'], value: '//NAS/Staging' },
        { op: 'set', path: ['ingestionTargetSubdir'], value: 'Library/ Month' },
        { op: 'unset', path: ['avWikiBaseUrl'] },
        { op: 'unset', path: ['cmadbCookie'] },
      ],
      42,
    );
  });

  it('persists tagList fields with single-line vs multiline formatting and unsets when cleared', async () => {
    const initialValues = {
      ...DEFAULT_VALUES,
      metadataTagBlacklist: 'OldSpam',
    };
    const { form, mutate } = makeForm({
      value: initialValues,
      base: DEFAULT_VALUES,
      user: { metadataTagBlacklist: 'OldSpam' },
      revision: 51,
    });
    render(<SettingsPage view="page" form={form} t={t} />);

    fireEvent.change(screen.getByLabelText(en.settingsField_fc2DefaultTags_label), {
      target: { value: ' FC2 , fc2，Uncensored ' },
    });
    fireEvent.change(screen.getByLabelText(en.settingsField_avWikiDefaultTags_label), {
      target: { value: 'AV-Wiki\nStandard\nav-wiki' },
    });
    fireEvent.change(screen.getByLabelText(en.settingsField_metadataTagBlacklist_label), {
      target: { value: '   ' },
    });

    const saveBtn = screen.getByRole('button', { name: en.settingsSaveBtn }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe(en.settingsSaved);
    });
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledWith(
      [
        { op: 'set', path: ['fc2DefaultTags'], value: 'FC2, Uncensored' },
        { op: 'set', path: ['avWikiDefaultTags'], value: 'AV-Wiki\nStandard' },
        { op: 'unset', path: ['metadataTagBlacklist'] },
      ],
      51,
    );
  });

  it('preserves draft when mutate returns false or rejects and succeeds on retry', async () => {
    const outcomes: Array<'false' | 'reject' | 'true'> = ['false', 'reject', 'true'];
    const { form, mutate } = makeForm({
      revision: 9,
      mutate: async () => {
        const next = outcomes.shift();
        if (next === 'reject') throw new Error('network error');
        return next === 'true';
      },
    });
    render(<SettingsPage view="page" form={form} t={t} />);

    const retentionInput = screen.getByLabelText(en.settingsField_backupRetentionCount_label) as HTMLInputElement;
    const saveBtn = screen.getByRole('button', { name: en.settingsSaveBtn }) as HTMLButtonElement;

    fireEvent.change(retentionInput, { target: { value: '25' } });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(en.settingsSaveFailed);
    });
    expect(retentionInput.value).toBe('25');
    expect(saveBtn.disabled).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(mutate).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('alert').textContent).toBe(en.settingsSaveFailed);
    });
    expect(retentionInput.value).toBe('25');

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(screen.getByRole('status').textContent).toBe(en.settingsSaved);
    });
    expect(mutate).toHaveBeenCalledTimes(3);
    expect(mutate).toHaveBeenLastCalledWith(
      [{ op: 'set', path: ['backupRetentionCount'], value: 25 }],
      9,
    );
  });

  it('resets edited fields and clears alerts on Cancel without calling mutate', () => {
    const { form, mutate } = makeForm();
    render(<SettingsPage view="page" form={form} t={t} />);

    const uncInput = screen.getByLabelText(en.settingsField_uncRoot_label) as HTMLInputElement;
    const subdirInput = screen.getByLabelText(en.settingsField_ingestionTargetSubdir_label) as HTMLInputElement;
    const cancelBtn = screen.getByRole('button', { name: en.settingsCancelBtn }) as HTMLButtonElement;

    expect(cancelBtn.disabled).toBe(true);

    fireEvent.change(uncInput, { target: { value: 'Z:\\Invalid' } });
    fireEvent.change(subdirInput, { target: { value: '../bad' } });
    expect(screen.getAllByRole('alert')).toHaveLength(2);
    expect(cancelBtn.disabled).toBe(false);

    fireEvent.click(cancelBtn);

    expect(uncInput.value).toBe('\\\\NAS\\MediaLibrary');
    expect(subdirInput.value).toBe('ingested');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(cancelBtn.disabled).toBe(true);
    expect(mutate).not.toHaveBeenCalled();
  });
});
