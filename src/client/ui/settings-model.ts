export type SettingsFieldGroup = 'pathsIngestion' | 'metadata' | 'backupProbe';

export type SettingsFieldKind = 'text' | 'password' | 'url' | 'number' | 'boolean';

export type SettingsFieldKey =
  | 'uncRoot'
  | 'stagingDir'
  | 'ingestionTargetSubdir'
  | 'ingestionAutoDateSubdir'
  | 'allowCrossDeviceCopy'
  | 'nasBackupDir'
  | 'tagstudioCopyPath'
  | 'cmadbBaseUrl'
  | 'ppvdbBaseUrl'
  | 'avWikiBaseUrl'
  | 'cmadbCookie'
  | 'ppvdbCookie'
  | 'autoDailyBackup'
  | 'backupRetentionCount'
  | 'preMigrateRetentionCount'
  | 'probeTimeoutMs';

export interface SettingsFieldDescriptor {
  readonly key: SettingsFieldKey;
  readonly group: SettingsFieldGroup;
  readonly kind: SettingsFieldKind;
  readonly defaultValue: string | boolean;
  readonly unsetOnEmpty: boolean;
  readonly required?: boolean;
  readonly allowEmptyUrl?: boolean;
  readonly min?: number;
  readonly max?: number;
}

export const SETTINGS_GROUPS: readonly SettingsFieldGroup[] = [
  'pathsIngestion',
  'metadata',
  'backupProbe',
];

export const SETTINGS_FIELDS: readonly SettingsFieldDescriptor[] = [
  {
    key: 'uncRoot',
    group: 'pathsIngestion',
    kind: 'text',
    defaultValue: '',
    unsetOnEmpty: false,
    required: true,
  },
  {
    key: 'stagingDir',
    group: 'pathsIngestion',
    kind: 'text',
    defaultValue: '',
    unsetOnEmpty: true,
  },
  {
    key: 'ingestionTargetSubdir',
    group: 'pathsIngestion',
    kind: 'text',
    defaultValue: 'ingested',
    unsetOnEmpty: false,
  },
  {
    key: 'ingestionAutoDateSubdir',
    group: 'pathsIngestion',
    kind: 'boolean',
    defaultValue: true,
    unsetOnEmpty: false,
  },
  {
    key: 'allowCrossDeviceCopy',
    group: 'pathsIngestion',
    kind: 'boolean',
    defaultValue: false,
    unsetOnEmpty: false,
  },
  {
    key: 'nasBackupDir',
    group: 'pathsIngestion',
    kind: 'text',
    defaultValue: '',
    unsetOnEmpty: true,
  },
  {
    key: 'tagstudioCopyPath',
    group: 'pathsIngestion',
    kind: 'text',
    defaultValue: '',
    unsetOnEmpty: true,
  },
  {
    key: 'cmadbBaseUrl',
    group: 'metadata',
    kind: 'url',
    defaultValue: 'https://fc2cmadb.com',
    unsetOnEmpty: false,
    allowEmptyUrl: false,
  },
  {
    key: 'ppvdbBaseUrl',
    group: 'metadata',
    kind: 'url',
    defaultValue: 'https://fc2ppvdb.com',
    unsetOnEmpty: false,
    allowEmptyUrl: false,
  },
  {
    key: 'avWikiBaseUrl',
    group: 'metadata',
    kind: 'url',
    defaultValue: 'https://av-wiki.net',
    unsetOnEmpty: true,
    allowEmptyUrl: true,
  },
  {
    key: 'cmadbCookie',
    group: 'metadata',
    kind: 'password',
    defaultValue: '',
    unsetOnEmpty: true,
  },
  {
    key: 'ppvdbCookie',
    group: 'metadata',
    kind: 'password',
    defaultValue: '',
    unsetOnEmpty: true,
  },
  {
    key: 'autoDailyBackup',
    group: 'backupProbe',
    kind: 'boolean',
    defaultValue: true,
    unsetOnEmpty: false,
  },
  {
    key: 'backupRetentionCount',
    group: 'backupProbe',
    kind: 'number',
    defaultValue: '14',
    unsetOnEmpty: false,
    min: 1,
    max: 100,
  },
  {
    key: 'preMigrateRetentionCount',
    group: 'backupProbe',
    kind: 'number',
    defaultValue: '5',
    unsetOnEmpty: false,
    min: 1,
    max: 50,
  },
  {
    key: 'probeTimeoutMs',
    group: 'backupProbe',
    kind: 'number',
    defaultValue: '5000',
    unsetOnEmpty: false,
    min: 100,
  },
];

export const SETTINGS_FIELD_KEYS: readonly SettingsFieldKey[] = SETTINGS_FIELDS.map((f) => f.key);

export type SettingsDraft = {
  [K in SettingsFieldKey]: K extends 'ingestionAutoDateSubdir' | 'allowCrossDeviceCopy' | 'autoDailyBackup'
    ? boolean
    : string;
};

export type SettingsValidationCode =
  | 'required'
  | 'invalidUrl'
  | 'invalidUrlProtocol'
  | 'invalidUrlCredentials'
  | 'invalidInteger'
  | 'outOfRange';

export type SettingsMutationOp =
  | { op: 'set'; path: string[]; value: string | number | boolean }
  | { op: 'unset'; path: string[] };

export function asSettingsRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

export function readSettingsDraft(
  value?: Record<string, unknown>,
  base?: Record<string, unknown>,
): SettingsDraft {
  const draft: Record<string, string | boolean> = {};
  for (const field of SETTINGS_FIELDS) {
    const raw = value?.[field.key] !== undefined ? value[field.key] : base?.[field.key];
    if (field.kind === 'boolean') {
      draft[field.key] = typeof raw === 'boolean' ? raw : Boolean(field.defaultValue);
    } else if (field.kind === 'number') {
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        draft[field.key] = String(raw);
      } else if (typeof raw === 'string') {
        draft[field.key] = raw;
      } else {
        draft[field.key] = String(field.defaultValue);
      }
    } else {
      draft[field.key] = typeof raw === 'string' ? raw : String(field.defaultValue);
    }
  }
  return draft as SettingsDraft;
}

export function validateSettingsDraft(
  draft: SettingsDraft,
): Partial<Record<SettingsFieldKey, SettingsValidationCode>> {
  const errors: Partial<Record<SettingsFieldKey, SettingsValidationCode>> = {};

  for (const field of SETTINGS_FIELDS) {
    if (field.required && String(draft[field.key]).trim() === '') {
      errors[field.key] = 'required';
      continue;
    }

    if (field.kind === 'url') {
      const trimmed = String(draft[field.key]).trim();
      if (trimmed === '') {
        if (!field.allowEmptyUrl) {
          errors[field.key] = 'invalidUrl';
        }
        continue;
      }
      if (/\s/.test(trimmed)) {
        errors[field.key] = 'invalidUrl';
        continue;
      }
      if (!/^https?:\/\//i.test(trimmed)) {
        errors[field.key] = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? 'invalidUrlProtocol' : 'invalidUrl';
        continue;
      }
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        errors[field.key] = 'invalidUrl';
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        errors[field.key] = 'invalidUrlProtocol';
        continue;
      }
      if (!parsed.hostname) {
        errors[field.key] = 'invalidUrl';
        continue;
      }
      if (parsed.username !== '' || parsed.password !== '') {
        errors[field.key] = 'invalidUrlCredentials';
      }
      continue;
    }

    if (field.kind === 'number') {
      const trimmed = String(draft[field.key]).trim();
      if (!/^-?\d+$/.test(trimmed)) {
        errors[field.key] = 'invalidInteger';
        continue;
      }
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num)) {
        errors[field.key] = 'invalidInteger';
        continue;
      }
      if (field.min !== undefined && num < field.min) {
        errors[field.key] = 'outOfRange';
        continue;
      }
      if (field.max !== undefined && num > field.max) {
        errors[field.key] = 'outOfRange';
      }
    }
  }

  return errors;
}

export function buildSettingsMutationOps(
  draft: SettingsDraft,
  baseline: SettingsDraft,
  touched: ReadonlySet<SettingsFieldKey>,
  userLayer?: Record<string, unknown>,
): SettingsMutationOp[] {
  const ops: SettingsMutationOp[] = [];

  for (const field of SETTINGS_FIELDS) {
    if (!touched.has(field.key)) {
      continue;
    }
    const hasUserOverride =
      userLayer !== undefined && Object.prototype.hasOwnProperty.call(userLayer, field.key);

    if (field.kind === 'boolean') {
      const next = Boolean(draft[field.key]);
      const prev = Boolean(baseline[field.key]);
      if (next !== prev) {
        ops.push({ op: 'set', path: [field.key], value: next });
      }
      continue;
    }

    if (field.kind === 'number') {
      const trimmed = String(draft[field.key]).trim();
      if (!/^-?\d+$/.test(trimmed)) {
        continue;
      }
      const nextNum = Number(trimmed);
      if (!Number.isSafeInteger(nextNum)) {
        continue;
      }
      const prevTrimmed = String(baseline[field.key]).trim();
      const prevNum = /^-?\d+$/.test(prevTrimmed) ? Number(prevTrimmed) : Number.NaN;
      if (nextNum !== prevNum) {
        ops.push({ op: 'set', path: [field.key], value: nextNum });
      }
      continue;
    }

    const rawNext = String(draft[field.key]);
    const rawPrev = String(baseline[field.key]);
    const nextBlank = rawNext.trim() === '';
    const prevBlank = rawPrev.trim() === '';

    if (field.kind === 'url') {
      const nextUrl = rawNext.trim();
      const prevUrl = rawPrev.trim();
      if (field.unsetOnEmpty && nextUrl === '') {
        if (prevUrl !== '' || hasUserOverride) {
          ops.push({ op: 'unset', path: [field.key] });
        }
        continue;
      }
      if (nextUrl !== prevUrl) {
        ops.push({ op: 'set', path: [field.key], value: nextUrl });
      }
      continue;
    }

    if (nextBlank) {
      if (field.unsetOnEmpty) {
        if (!prevBlank || hasUserOverride) {
          ops.push({ op: 'unset', path: [field.key] });
        }
      } else if (!prevBlank) {
        ops.push({ op: 'set', path: [field.key], value: '' });
      }
      continue;
    }

    if (rawNext !== rawPrev) {
      ops.push({ op: 'set', path: [field.key], value: rawNext });
    }
  }

  return ops;
}
