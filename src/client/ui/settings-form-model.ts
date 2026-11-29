export type SettingsFieldKey =
  | 'uncRoot'
  | 'stagingDir'
  | 'ingestionTargetSubdir'
  | 'ingestionAutoDateSubdir'
  | 'allowCrossDeviceCopy'
  | 'tagstudioCopyPath'
  | 'nasBackupDir'
  | 'autoDailyBackup'
  | 'backupRetentionCount'
  | 'preMigrateRetentionCount'
  | 'probeTimeoutMs'
  | 'cmadbBaseUrl'
  | 'ppvdbBaseUrl'
  | 'avWikiBaseUrl'
  | 'cmadbCookie'
  | 'ppvdbCookie';

export interface SettingsDraft {
  uncRoot: string;
  stagingDir: string;
  ingestionTargetSubdir: string;
  ingestionAutoDateSubdir: boolean;
  allowCrossDeviceCopy: boolean;
  tagstudioCopyPath: string;
  nasBackupDir: string;
  autoDailyBackup: boolean;
  backupRetentionCount: string;
  preMigrateRetentionCount: string;
  probeTimeoutMs: string;
  cmadbBaseUrl: string;
  ppvdbBaseUrl: string;
  avWikiBaseUrl: string;
  cmadbCookie: string;
  ppvdbCookie: string;
}

export type SettingsValidationErrorCode =
  | 'required'
  | 'invalidUrl'
  | 'invalidIntRange';

export interface SettingsFieldError {
  readonly code: SettingsValidationErrorCode;
  readonly min?: number;
  readonly max?: number;
}

export type SettingsValidationErrors = Partial<Record<SettingsFieldKey, SettingsFieldError>>;

export type SettingsMutationOp =
  | { op: 'set'; path: string[]; value: string | number | boolean }
  | { op: 'unset'; path: string[] };

function isValidHttpBaseUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

const OPTIONAL_UNSET_STRING_FIELDS = [
  'stagingDir',
  'tagstudioCopyPath',
  'nasBackupDir',
  'cmadbCookie',
  'ppvdbCookie',
] as const;

const URL_FIELDS = [
  'cmadbBaseUrl',
  'ppvdbBaseUrl',
  'avWikiBaseUrl',
] as const;

const BOOLEAN_FIELDS = [
  'ingestionAutoDateSubdir',
  'allowCrossDeviceCopy',
  'autoDailyBackup',
] as const;

const NUMBER_FIELD_RULES: Record<
  'backupRetentionCount' | 'preMigrateRetentionCount' | 'probeTimeoutMs',
  { readonly min: number; readonly max?: number; readonly fallback: number }
> = {
  backupRetentionCount: { min: 1, max: 100, fallback: 14 },
  preMigrateRetentionCount: { min: 1, max: 50, fallback: 5 },
  probeTimeoutMs: { min: 100, fallback: 5000 },
};

const ALL_DRAFT_KEYS: readonly SettingsFieldKey[] = [
  'uncRoot',
  'stagingDir',
  'ingestionTargetSubdir',
  'ingestionAutoDateSubdir',
  'allowCrossDeviceCopy',
  'tagstudioCopyPath',
  'nasBackupDir',
  'autoDailyBackup',
  'backupRetentionCount',
  'preMigrateRetentionCount',
  'probeTimeoutMs',
  'cmadbBaseUrl',
  'ppvdbBaseUrl',
  'avWikiBaseUrl',
  'cmadbCookie',
  'ppvdbCookie',
];

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function readStr(rec: Record<string, unknown>, key: string, fallback: string): string {
  return typeof rec[key] === 'string' ? rec[key] : fallback;
}

function readBool(rec: Record<string, unknown>, key: string, fallback: boolean): boolean {
  return typeof rec[key] === 'boolean' ? rec[key] : fallback;
}

function readNumStr(rec: Record<string, unknown>, key: string, fallback: number): string {
  const value = rec[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return String(fallback);
}

/**
 * Project a DSH ConfigFormSnapshot `value` object into a flat editable SettingsDraft.
 * Intentionally excludes `dataDir` (non-volatile, requires restart).
 */
export function readSettingsDraft(rawValue: unknown): SettingsDraft {
  const rec = asRecord(rawValue);
  return {
    uncRoot: readStr(rec, 'uncRoot', ''),
    stagingDir: readStr(rec, 'stagingDir', ''),
    ingestionTargetSubdir: readStr(rec, 'ingestionTargetSubdir', 'ingested'),
    ingestionAutoDateSubdir: readBool(rec, 'ingestionAutoDateSubdir', true),
    allowCrossDeviceCopy: readBool(rec, 'allowCrossDeviceCopy', false),
    tagstudioCopyPath: readStr(rec, 'tagstudioCopyPath', ''),
    nasBackupDir: readStr(rec, 'nasBackupDir', ''),
    autoDailyBackup: readBool(rec, 'autoDailyBackup', true),
    backupRetentionCount: readNumStr(rec, 'backupRetentionCount', NUMBER_FIELD_RULES.backupRetentionCount.fallback),
    preMigrateRetentionCount: readNumStr(rec, 'preMigrateRetentionCount', NUMBER_FIELD_RULES.preMigrateRetentionCount.fallback),
    probeTimeoutMs: readNumStr(rec, 'probeTimeoutMs', NUMBER_FIELD_RULES.probeTimeoutMs.fallback),
    cmadbBaseUrl: readStr(rec, 'cmadbBaseUrl', 'https://fc2cmadb.com'),
    ppvdbBaseUrl: readStr(rec, 'ppvdbBaseUrl', 'https://fc2ppvdb.com'),
    avWikiBaseUrl: readStr(rec, 'avWikiBaseUrl', 'https://av-wiki.net'),
    cmadbCookie: readStr(rec, 'cmadbCookie', ''),
    ppvdbCookie: readStr(rec, 'ppvdbCookie', ''),
  };
}

function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function validateSettingsDraft(draft: SettingsDraft): SettingsValidationErrors {
  const errors: SettingsValidationErrors = {};

  if (draft.uncRoot.trim().length === 0) {
    errors.uncRoot = { code: 'required' };
  }

  for (const key of URL_FIELDS) {
    const trimmed = draft[key].trim();
    if (key === 'avWikiBaseUrl' && trimmed.length === 0) {
      continue;
    }
    if (!isValidHttpBaseUrl(trimmed)) {
      errors[key] = { code: 'invalidUrl' };
    }
  }

  for (const key of ['backupRetentionCount', 'preMigrateRetentionCount', 'probeTimeoutMs'] as const) {
    const rule = NUMBER_FIELD_RULES[key];
    const parsed = parseStrictInt(draft[key]);
    if (parsed === null || parsed < rule.min || (rule.max !== undefined && parsed > rule.max)) {
      errors[key] =
        rule.max !== undefined
          ? { code: 'invalidIntRange', min: rule.min, max: rule.max }
          : { code: 'invalidIntRange', min: rule.min };
    }
  }

  return errors;
}

export function isSettingsDraftDirty(baseline: SettingsDraft, draft: SettingsDraft): boolean {
  return ALL_DRAFT_KEYS.some((key) => baseline[key] !== draft[key]);
}

/**
 * Compute minimal incremental DSH settings mutation operations between baseline and draft.
 * - Optional string fields cleared to blank emit `{ op: 'unset' }` so the key is removed from cordis.patch.yml.
 * - `ingestionTargetSubdir` cleared to blank emits `{ op: 'set', value: '' }` to override its `'ingested'` default.
 * - Non-blank path/cookie strings are preserved verbatim (trimmed only to test blankness).
 */
export function buildSettingsMutationOps(
  baseline: SettingsDraft,
  draft: SettingsDraft,
): SettingsMutationOp[] {
  const ops: SettingsMutationOp[] = [];

  if (draft.uncRoot !== baseline.uncRoot && draft.uncRoot.trim().length > 0) {
    ops.push({ op: 'set', path: ['uncRoot'], value: draft.uncRoot });
  }

  for (const key of OPTIONAL_UNSET_STRING_FIELDS) {
    const nextBlank = draft[key].trim().length === 0;
    const prevBlank = baseline[key].trim().length === 0;
    if (nextBlank) {
      if (!prevBlank) {
        ops.push({ op: 'unset', path: [key] });
      }
    } else if (draft[key] !== baseline[key]) {
      ops.push({ op: 'set', path: [key], value: draft[key] });
    }
  }

  const nextSubdirBlank = draft.ingestionTargetSubdir.trim().length === 0;
  const prevSubdirBlank = baseline.ingestionTargetSubdir.trim().length === 0;
  if (nextSubdirBlank) {
    if (!prevSubdirBlank) {
      ops.push({ op: 'set', path: ['ingestionTargetSubdir'], value: '' });
    }
  } else if (draft.ingestionTargetSubdir !== baseline.ingestionTargetSubdir) {
    ops.push({ op: 'set', path: ['ingestionTargetSubdir'], value: draft.ingestionTargetSubdir });
  }

  for (const key of BOOLEAN_FIELDS) {
    if (draft[key] !== baseline[key]) {
      ops.push({ op: 'set', path: [key], value: draft[key] });
    }
  }

  for (const key of ['backupRetentionCount', 'preMigrateRetentionCount', 'probeTimeoutMs'] as const) {
    const nextVal = parseStrictInt(draft[key]);
    const prevVal = parseStrictInt(baseline[key]);
    if (nextVal !== null && nextVal !== prevVal) {
      ops.push({ op: 'set', path: [key], value: nextVal });
    }
  }

  for (const key of URL_FIELDS) {
    const nextUrl = draft[key].trim();
    const prevUrl = baseline[key].trim();
    if (nextUrl !== prevUrl) {
      ops.push({ op: 'set', path: [key], value: nextUrl });
    }
  }

  return ops;
}
