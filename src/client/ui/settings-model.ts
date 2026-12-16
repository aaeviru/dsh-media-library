import { MAX_TAG_RULE_ENTRY_LENGTH, parseTagListConfig } from '../../domain/metadata-tag-rules.ts';
import { normalizePath } from '../../domain/paths.ts';

export type SettingsFieldGroup = 'pathsIngestion' | 'metadata' | 'backupProbe';
export type SettingsFieldKind = 'uncRoot' | 'path' | 'targetSubdir' | 'url' | 'secret' | 'tagList' | 'number' | 'boolean';
export type SettingsFieldKey =
  | 'uncRoot' | 'stagingDir' | 'ingestionTargetSubdir' | 'ingestionAutoDateSubdir'
  | 'allowCrossDeviceCopy' | 'nasBackupDir' | 'tagstudioCopyPath'
  | 'cmadbBaseUrl' | 'ppvdbBaseUrl' | 'avWikiBaseUrl' | 'cmadbCookie' | 'ppvdbCookie'
  | 'fc2DefaultTags' | 'avWikiDefaultTags' | 'metadataTagBlacklist'
  | 'autoDailyBackup' | 'backupRetentionCount' | 'preMigrateRetentionCount' | 'probeTimeoutMs';

export interface SettingsFieldDescriptor {
  readonly key: SettingsFieldKey;
  readonly group: SettingsFieldGroup;
  readonly kind: SettingsFieldKind;
  readonly defaultValue: string | boolean;
  readonly unsetOnEmpty: boolean;
  readonly allowEmptyUrl?: boolean;
  readonly min?: number;
  readonly max?: number;
}

export type SettingsDraft = {
  [K in SettingsFieldKey]: K extends 'ingestionAutoDateSubdir' | 'allowCrossDeviceCopy' | 'autoDailyBackup'
    ? boolean
    : string;
};

export type SettingsValidationCode =
  | 'required' | 'invalidUncRoot' | 'invalidTargetSubdir'
  | 'invalidUrl' | 'invalidUrlProtocol' | 'invalidUrlCredentials'
  | 'tagTooLong'
  | 'invalidInteger' | 'outOfRange';

export type SettingsMutationOp =
  | { op: 'set'; path: string[]; value: string | number | boolean }
  | { op: 'unset'; path: string[] };

export type SettingsFieldParseResult =
  | { readonly ok: false; readonly error: SettingsValidationCode }
  | { readonly ok: true; readonly op: 'set'; readonly value: string | number | boolean }
  | { readonly ok: true; readonly op: 'unset' };

export interface SettingsFieldCodec {
  readonly read: (raw: unknown, field: SettingsFieldDescriptor) => string | boolean;
  readonly parse: (rawDraft: string | boolean, field: SettingsFieldDescriptor) => SettingsFieldParseResult;
}

const uncRootField = (key: SettingsFieldKey, group: SettingsFieldGroup): SettingsFieldDescriptor =>
  ({ key, group, kind: 'uncRoot', defaultValue: '', unsetOnEmpty: false });
const pathField = (key: SettingsFieldKey, group: SettingsFieldGroup): SettingsFieldDescriptor =>
  ({ key, group, kind: 'path', defaultValue: '', unsetOnEmpty: true });
const targetSubdirField = (key: SettingsFieldKey, group: SettingsFieldGroup, defaultValue: string): SettingsFieldDescriptor =>
  ({ key, group, kind: 'targetSubdir', defaultValue, unsetOnEmpty: false });
const urlField = (key: SettingsFieldKey, group: SettingsFieldGroup, defaultValue: string, allowEmptyUrl = false): SettingsFieldDescriptor =>
  ({ key, group, kind: 'url', defaultValue, unsetOnEmpty: allowEmptyUrl, allowEmptyUrl });
const secretField = (key: SettingsFieldKey, group: SettingsFieldGroup): SettingsFieldDescriptor =>
  ({ key, group, kind: 'secret', defaultValue: '', unsetOnEmpty: true });
const tagListField = (key: SettingsFieldKey, group: SettingsFieldGroup): SettingsFieldDescriptor =>
  ({ key, group, kind: 'tagList', defaultValue: '', unsetOnEmpty: true });
const intField = (key: SettingsFieldKey, group: SettingsFieldGroup, defaultValue: string, min: number, max?: number): SettingsFieldDescriptor =>
  (max === undefined
    ? { key, group, kind: 'number', defaultValue, unsetOnEmpty: false, min }
    : { key, group, kind: 'number', defaultValue, unsetOnEmpty: false, min, max });
const boolField = (key: SettingsFieldKey, group: SettingsFieldGroup, defaultValue: boolean): SettingsFieldDescriptor =>
  ({ key, group, kind: 'boolean', defaultValue, unsetOnEmpty: false });

export const SETTINGS_GROUPS: readonly SettingsFieldGroup[] = ['pathsIngestion', 'metadata', 'backupProbe'];

export const SETTINGS_FIELDS: readonly SettingsFieldDescriptor[] = [
  uncRootField('uncRoot', 'pathsIngestion'),
  pathField('stagingDir', 'pathsIngestion'),
  targetSubdirField('ingestionTargetSubdir', 'pathsIngestion', 'ingested'),
  boolField('ingestionAutoDateSubdir', 'pathsIngestion', true),
  boolField('allowCrossDeviceCopy', 'pathsIngestion', false),
  pathField('nasBackupDir', 'pathsIngestion'),
  pathField('tagstudioCopyPath', 'pathsIngestion'),
  urlField('cmadbBaseUrl', 'metadata', 'https://fc2cmadb.com'),
  urlField('ppvdbBaseUrl', 'metadata', 'https://fc2ppvdb.com'),
  urlField('avWikiBaseUrl', 'metadata', 'https://av-wiki.net', true),
  secretField('cmadbCookie', 'metadata'),
  secretField('ppvdbCookie', 'metadata'),
  tagListField('fc2DefaultTags', 'metadata'),
  tagListField('avWikiDefaultTags', 'metadata'),
  tagListField('metadataTagBlacklist', 'metadata'),
  boolField('autoDailyBackup', 'backupProbe', true),
  intField('backupRetentionCount', 'backupProbe', '14', 1, 100),
  intField('preMigrateRetentionCount', 'backupProbe', '5', 1, 50),
  intField('probeTimeoutMs', 'backupProbe', '5000', 100),
];

export const SETTINGS_FIELD_KEYS: readonly SettingsFieldKey[] = SETTINGS_FIELDS.map((f) => f.key);

const okSet = (value: string | number | boolean): SettingsFieldParseResult => ({ ok: true, op: 'set', value });
const okUnset: SettingsFieldParseResult = { ok: true, op: 'unset' };
const fail = (error: SettingsValidationCode): SettingsFieldParseResult => ({ ok: false, error });
const readString = (raw: unknown, field: SettingsFieldDescriptor): string =>
  (typeof raw === 'string' ? raw : String(field.defaultValue));
const emptyResult = (field: SettingsFieldDescriptor): SettingsFieldParseResult =>
  (field.unsetOnEmpty ? okUnset : okSet(''));

const FIELD_CODECS: Readonly<Record<SettingsFieldKind, SettingsFieldCodec>> = {
  uncRoot: {
    read: readString,
    parse(rawDraft) {
      const trimmed = String(rawDraft).trim();
      if (!trimmed) return fail('required');
      const parsed = normalizePath(trimmed);
      return parsed.ok && parsed.path.startsWith('//') ? okSet(parsed.path) : fail('invalidUncRoot');
    },
  },
  path: {
    read: readString,
    parse(rawDraft, field) {
      const trimmed = String(rawDraft).trim();
      if (!trimmed) return emptyResult(field);
      const parsed = normalizePath(trimmed);
      return okSet(parsed.ok ? parsed.path : trimmed);
    },
  },
  targetSubdir: {
    read: readString,
    parse(rawDraft) {
      const parsed = normalizePath(String(rawDraft).trim());
      if (!parsed.ok || parsed.path.startsWith('/') || /^[A-Za-z]:/.test(parsed.path)) {
        return fail('invalidTargetSubdir');
      }
      return okSet(parsed.path);
    },
  },
  url: {
    read: readString,
    parse(rawDraft, field) {
      const trimmed = String(rawDraft).trim();
      if (!trimmed) return field.allowEmptyUrl ? emptyResult(field) : fail('invalidUrl');
      if (/\s/.test(trimmed)) return fail('invalidUrl');
      if (!/^https?:\/\//i.test(trimmed)) {
        return fail(/^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? 'invalidUrlProtocol' : 'invalidUrl');
      }
      let parsed: URL;
      try { parsed = new URL(trimmed); } catch { return fail('invalidUrl'); }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fail('invalidUrlProtocol');
      if (!parsed.hostname) return fail('invalidUrl');
      if (parsed.username !== '' || parsed.password !== '') return fail('invalidUrlCredentials');
      return okSet(trimmed);
    },
  },
  secret: {
    read: readString,
    parse(rawDraft, field) {
      const raw = String(rawDraft);
      return raw.trim() ? okSet(raw) : emptyResult(field);
    },
  },
  tagList: {
    read: readString,
    parse(rawDraft, field) {
      const raw = String(rawDraft);
      const tags = parseTagListConfig(raw);
      if (tags.length === 0) return emptyResult(field);
      if (tags.some((tag) => tag.length > MAX_TAG_RULE_ENTRY_LENGTH)) {
        return fail('tagTooLong');
      }
      return okSet(raw.includes('\n') ? tags.join('\n') : tags.join(', '));
    },
  },
  number: {
    read: (raw, field) => (typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : readString(raw, field)),
    parse(rawDraft, field) {
      const trimmed = String(rawDraft).trim();
      if (!/^-?\d+$/.test(trimmed)) return fail('invalidInteger');
      const num = Number(trimmed);
      if (!Number.isSafeInteger(num)) return fail('invalidInteger');
      if ((field.min !== undefined && num < field.min) || (field.max !== undefined && num > field.max)) {
        return fail('outOfRange');
      }
      return okSet(num);
    },
  },
  boolean: {
    read: (raw, field) => (typeof raw === 'boolean' ? raw : Boolean(field.defaultValue)),
    parse: (rawDraft) => okSet(Boolean(rawDraft)),
  },
};

const parseField = (field: SettingsFieldDescriptor, rawDraft: string | boolean): SettingsFieldParseResult =>
  FIELD_CODECS[field.kind].parse(rawDraft, field);

export function asSettingsRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function readSettingsDraft(value?: Record<string, unknown>, base?: Record<string, unknown>): SettingsDraft {
  const draft: Record<string, string | boolean> = {};
  for (const field of SETTINGS_FIELDS) {
    const raw = value?.[field.key] !== undefined ? value[field.key] : base?.[field.key];
    draft[field.key] = FIELD_CODECS[field.kind].read(raw, field);
  }
  return draft as SettingsDraft;
}

export function validateSettingsDraft(draft: SettingsDraft): Partial<Record<SettingsFieldKey, SettingsValidationCode>> {
  const errors: Partial<Record<SettingsFieldKey, SettingsValidationCode>> = {};
  for (const field of SETTINGS_FIELDS) {
    const parsed = parseField(field, draft[field.key]);
    if (!parsed.ok) errors[field.key] = parsed.error;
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
    if (!touched.has(field.key)) continue;
    const next = parseField(field, draft[field.key]);
    if (!next.ok) continue;
    const prev = parseField(field, baseline[field.key]);
    const hasUserOverride = userLayer !== undefined && Object.prototype.hasOwnProperty.call(userLayer, field.key);
    if (next.op === 'unset') {
      if (!prev.ok || prev.op !== 'unset' || hasUserOverride) ops.push({ op: 'unset', path: [field.key] });
    } else if (!prev.ok || prev.op !== 'set' || prev.value !== next.value) {
      ops.push({ op: 'set', path: [field.key], value: next.value });
    }
  }
  return ops;
}
