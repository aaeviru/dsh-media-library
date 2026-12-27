import type { MutationError, MutationErrorCode } from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';

type Translate = (key: MediaLibraryKey) => string;

const ERROR_KEYS: Partial<Record<MutationErrorCode, MediaLibraryKey>> = {
  REVISION_CONFLICT: 'errRevisionConflict',
  TAG_NAME_CONFLICT: 'errTagNameConflict',
  ALIAS_CONFLICT: 'errAliasConflict',
  BATCH_TOO_LARGE: 'errBatchTooLarge',
  TAG_IN_USE: 'errTagInUse',
  MERGE_WOULD_CREATE_CYCLE: 'errMergeCycle',
  TAG_PARENT_CYCLE: 'errTagParentCycle',
  TAG_PARENT_CONFLICT: 'errTagParentConflict',
  TAG_PARENT_NOT_FOUND: 'errTagParentNotFound',
  TAG_ARCHIVED: 'errTagArchived',
  READ_ONLY_DEGRADED: 'errReadOnlyDegraded',
};

export function describeMutationError(t: Translate, error: MutationError): string {
  const key = ERROR_KEYS[error.code];
  const label = key ? t(key) : t('errGeneric');
  return `[${error.code}] ${label} — ${error.message}`;
}
