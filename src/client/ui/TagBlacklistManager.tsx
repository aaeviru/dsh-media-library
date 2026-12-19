import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeTagRuleKey, parseTagListConfig } from '../../domain/metadata-tag-rules.ts';
import type { TagBlacklistEntry } from '../../types.ts';
import type { MediaLibraryKey } from '../locales.ts';
import type { MediaLibraryNamespace } from '../namespace.ts';
import { cx } from './primitives.ts';
import css from './styles.module.css';

type Translate = (key: MediaLibraryKey) => string;

export type BlacklistMediaLibrarySlice = Partial<
  Pick<
    MediaLibraryNamespace,
    'listTagBlacklist' | 'addTagBlacklistEntries' | 'removeTagBlacklistEntry' | 'clearTagBlacklist'
  >
>;

export interface TagBlacklistManagerProps {
  readonly t: Translate;
  readonly mediaLibrary: BlacklistMediaLibrarySlice;
  readonly degraded?: boolean | undefined;
  readonly refreshToken?: number | undefined;
  readonly onChanged?: ((entries: readonly TagBlacklistEntry[]) => void) | undefined;
  readonly testIdPrefix?: string | undefined;
  readonly compact?: boolean | undefined;
}

/**
 * Reusable visual scraped-tag blacklist manager backed by SQLite RPCs.
 * Supports search filtering, comma/newline batch add, one-click chip removal,
 * and 2-step clear-all confirmation.
 */
export function TagBlacklistManager({
  t,
  mediaLibrary,
  degraded = false,
  refreshToken = 0,
  onChanged,
  testIdPrefix = 'tag-blacklist',
  compact = false,
}: TagBlacklistManagerProps) {
  const [entries, setEntries] = useState<readonly TagBlacklistEntry[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [addInput, setAddInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const canWrite =
    !degraded &&
    !busy &&
    typeof mediaLibrary.addTagBlacklistEntries === 'function' &&
    typeof mediaLibrary.removeTagBlacklistEntry === 'function';

  const loadEntries = useCallback(async () => {
    if (typeof mediaLibrary.listTagBlacklist !== 'function') {
      setLoaded(true);
      return;
    }
    const reqSeq = ++reqSeqRef.current;
    try {
      const res = await mediaLibrary.listTagBlacklist();
      if (reqSeq !== reqSeqRef.current) return;
      if (res.ok) {
        setEntries(res.value);
        setError(null);
      } else {
        setError(res.error.message || t('rpcError'));
      }
    } catch (err) {
      if (reqSeq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqSeq === reqSeqRef.current) {
        setLoaded(true);
      }
    }
  }, [mediaLibrary, t]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries, refreshToken]);

  const filteredEntries = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return entries;
    const normQuery = normalizeTagRuleKey(trimmed);
    const lowerQuery = trimmed.toLowerCase();
    return entries.filter(
      (entry) =>
        entry.normalizedName.includes(normQuery) ||
        entry.rawName.toLowerCase().includes(lowerQuery),
    );
  }, [entries, searchQuery]);

  const parsedAddCount = useMemo(() => parseTagListConfig(addInput).length, [addInput]);

  const handleAdd = async () => {
    if (!canWrite || parsedAddCount === 0 || !mediaLibrary.addTagBlacklistEntries) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await mediaLibrary.addTagBlacklistEntries({ names: [addInput] });
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      if (!res.value.ok) {
        setError(res.value.message);
        return;
      }
      setEntries(res.value.entries);
      setAddInput('');
      setConfirmingClear(false);
      setMessage(
        `${t('blacklistAddedPrefix')}: ${res.value.addedCount}` +
          (res.value.alreadyPresentCount > 0
            ? ` · ${t('blacklistAlreadyPresentPrefix')}: ${res.value.alreadyPresentCount}`
            : ''),
      );
      onChanged?.(res.value.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (entry: TagBlacklistEntry) => {
    if (!canWrite || !mediaLibrary.removeTagBlacklistEntry) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await mediaLibrary.removeTagBlacklistEntry(
        entry.id > 0 ? { id: entry.id } : { rawName: entry.rawName },
      );
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      if (!res.value.ok) {
        setError(res.value.message);
        return;
      }
      setEntries(res.value.entries);
      setMessage(`${t('blacklistRemovedMsg')}: ${entry.rawName}`);
      onChanged?.(res.value.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleClearAll = async () => {
    if (degraded || busy || typeof mediaLibrary.clearTagBlacklist !== 'function') return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await mediaLibrary.clearTagBlacklist();
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      if (!res.value.ok) {
        setError(res.value.message);
        return;
      }
      setEntries(res.value.entries);
      setConfirmingClear(false);
      setMessage(`${t('blacklistClearedMsg')} (${res.value.removedCount})`);
      onChanged?.(res.value.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid={testIdPrefix}
      className={cx(css.stackSm, compact && css.blacklistCompactBox)}
    >
      <div className={css.rowBetween}>
        <div className={css.rowTight}>
          <strong className={compact ? css.fieldLabel : css.sectionTitle}>
            {t('blacklistHeading')}
          </strong>
          <span
            data-testid={`${testIdPrefix}-count`}
            className={cx(css.pillChip, css.pillChipStatic)}
          >
            {entries.length}
          </span>
        </div>
        {entries.length > 0 && !confirmingClear && typeof mediaLibrary.clearTagBlacklist === 'function' ? (
          <button
            type="button"
            data-testid={`${testIdPrefix}-clear-btn`}
            disabled={degraded || busy}
            onClick={() => setConfirmingClear(true)}
            className={cx(css.btn, css.btnSm)}
          >
            {t('blacklistClearBtn')}
          </button>
        ) : null}
      </div>

      {!compact ? <div className={css.mutedSm}>{t('blacklistHint')}</div> : null}

      {confirmingClear ? (
        <div
          role="alert"
          data-testid={`${testIdPrefix}-clear-confirm`}
          className={cx(css.banner, css.bannerDanger, css.blacklistUndoBar)}
        >
          <span>
            {t('blacklistClearConfirmPrompt')} ({entries.length})
          </span>
          <div className={css.rowTight}>
            <button
              type="button"
              data-testid={`${testIdPrefix}-clear-confirm-btn`}
              disabled={degraded || busy}
              onClick={() => void handleClearAll()}
              className={cx(css.btn, css.btnSm)}
            >
              {t('blacklistClearConfirmBtn')}
            </button>
            <button
              type="button"
              data-testid={`${testIdPrefix}-clear-cancel-btn`}
              disabled={busy}
              onClick={() => setConfirmingClear(false)}
              className={cx(css.btn, css.btnSm)}
            >
              {t('blacklistClearCancelBtn')}
            </button>
          </div>
        </div>
      ) : null}

      <div className={css.rowTight}>
        <input
          type="text"
          data-testid={`${testIdPrefix}-add-input`}
          value={addInput}
          disabled={degraded || busy || typeof mediaLibrary.addTagBlacklistEntries !== 'function'}
          placeholder={t('blacklistAddPlaceholder')}
          onChange={(e) => setAddInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleAdd();
            }
          }}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid={`${testIdPrefix}-add-btn`}
          disabled={!canWrite || parsedAddCount === 0}
          onClick={() => void handleAdd()}
          className={cx(css.btn, css.btnPrimary, compact && css.btnSm)}
        >
          {t('blacklistAddBtn')}
        </button>
      </div>

      {entries.length > 0 ? (
        <input
          type="text"
          data-testid={`${testIdPrefix}-search-input`}
          value={searchQuery}
          placeholder={t('blacklistSearchPlaceholder')}
          onChange={(e) => setSearchQuery(e.target.value)}
          className={cx(css.control, css.controlFull)}
        />
      ) : null}

      {message ? (
        <div role="status" data-testid={`${testIdPrefix}-message`} className={cx(css.banner, css.bannerSuccess)}>
          {message}
        </div>
      ) : null}

      {error ? (
        <div role="alert" data-testid={`${testIdPrefix}-error`} className={cx(css.banner, css.bannerDanger)}>
          {error}
        </div>
      ) : null}

      {!loaded ? null : entries.length === 0 ? (
        <div data-testid={`${testIdPrefix}-empty`} className={css.mutedSm}>
          {t('blacklistEmpty')}
        </div>
      ) : filteredEntries.length === 0 ? (
        <div data-testid={`${testIdPrefix}-no-match`} className={css.mutedSm}>
          {t('blacklistNoMatch')}
        </div>
      ) : (
        <div data-testid={`${testIdPrefix}-list`} className={css.blacklistChips}>
          {filteredEntries.map((entry) => (
            <span
              key={entry.id}
              data-testid={`${testIdPrefix}-item-${entry.id}`}
              data-normalized-name={entry.normalizedName}
              className={cx(css.pillChip, css.pillChipStatic, css.pillChipDanger)}
            >
              <span>{entry.rawName}</span>
              <button
                type="button"
                data-testid={`${testIdPrefix}-remove-${entry.id}`}
                disabled={!canWrite}
                aria-label={`${t('blacklistRemoveAriaPrefix')} ${entry.rawName}`}
                title={`${t('blacklistRemoveAriaPrefix')} ${entry.rawName}`}
                onClick={() => void handleRemove(entry)}
                className={css.chipRemoveBtn}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
