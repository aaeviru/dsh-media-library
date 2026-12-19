import { useMemo, useState } from 'react';
import type { MediaSearchItem, TopTagGroup } from '../types.ts';
import { describeMutationError } from './TagManagementPanel.tsx';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { TagQuickBrowser } from './ui/TagQuickBrowser.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';

type Translate = (key: MediaLibraryKey) => string;

export const MAX_BATCH_MEDIA = 200;

/**
 * Batch add/remove of tags on the rows selected in search results (`B3`/`B7`).
 * Keeps row selection after applying or removing tags (Issue #47 B1) and awaits
 * `onApplied()` before releasing `busy` so consecutive batch actions always carry
 * fresh optimistic-concurrency `revision` values.
 */
export function BatchTagBar({
  t,
  mediaLibrary,
  selectedItems,
  topGroups,
  refreshToken,
  onClearSelection,
  onApplied,
}: {
  t: Translate;
  mediaLibrary: MediaLibraryNamespace;
  selectedItems: readonly MediaSearchItem[];
  topGroups?: readonly TopTagGroup[] | undefined;
  refreshToken?: number | undefined;
  onClearSelection: () => void;
  onApplied: () => Promise<void> | void;
}) {
  const [query, setQuery] = useState('');
  const [tagId, setTagId] = useState<number | null>(null);
  const [localRefreshToken, setLocalRefreshToken] = useState(0);
  const bumpLocalRefresh = () => {
    if (refreshToken === undefined) {
      setLocalRefreshToken((n) => n + 1);
    }
  };
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const count = selectedItems.length;
  const tooMany = count > MAX_BATCH_MEDIA;
  const canApply = !busy && count > 0 && !tooMany;

  // Union of tags currently present on the selected rows for one-click removal.
  const assignedTags = useMemo(() => {
    const map = new Map<number, { id: number; name: string; itemCount: number }>();
    for (const item of selectedItems) {
      for (const tag of item.tags) {
        const existing = map.get(tag.id);
        if (existing) existing.itemCount += 1;
        else map.set(tag.id, { id: tag.id, name: tag.name, itemCount: 1 });
      }
    }
    return [...map.values()].sort((a, b) => b.itemCount - a.itemCount || a.name.localeCompare(b.name));
  }, [selectedItems]);

  const activeTagIds = useMemo(() => {
    const ids = new Set<number>();
    if (count === 0) return ids;
    for (const tag of assignedTags) {
      if (tag.itemCount === count) ids.add(tag.id);
    }
    return ids;
  }, [assignedTags, count]);

  const applyTagId = async (mode: 'add' | 'remove', targetTagId: number) => {
    if (busy || count === 0 || tooMany) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await mediaLibrary.setMediaTags({
        mediaIds: selectedItems.map((item) => item.mediaId),
        addTagIds: mode === 'add' ? [targetTagId] : undefined,
        removeTagIds: mode === 'remove' ? [targetTagId] : undefined,
        expectedMediaRevisions: selectedItems.map((item) => ({ mediaId: item.mediaId, revision: item.revision })),
      });
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
      } else if (res.value.ok) {
        setMessage(
          `${t('batchDone')}: +${res.value.added} / −${res.value.removed} / =${res.value.unchanged}`,
        );
        // Issue #47 B1: preserve selected rows and await fresh revisions before unlocking busy.
        bumpLocalRefresh();
        await Promise.resolve(onApplied());
      } else {
        const failure = res.value;
        const detail = failure.failures
          .slice(0, 5)
          .map((f) => `#${f.mediaId ?? f.tagId ?? '?'}: ${f.code}`)
          .join('; ');
        setError(`${describeMutationError(t, failure)}${detail ? ` (${detail})` : ''}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateAndAdd = async (tagNameOverride?: string) => {
    const nameToCreate = (tagNameOverride ?? query).trim();
    if (!nameToCreate || busy) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const created = await mediaLibrary.createTag({ name: nameToCreate });
      if (!created.ok) {
        setError(created.error.message || t('rpcError'));
        return;
      }
      if (!created.value.ok) {
        setError(describeMutationError(t, created.value));
        return;
      }
      const newTagId = created.value.tagId;
      setQuery('');
      setTagId(null);
      if (count > 0 && !tooMany) {
        const res = await mediaLibrary.setMediaTags({
          mediaIds: selectedItems.map((item) => item.mediaId),
          addTagIds: [newTagId],
          expectedMediaRevisions: selectedItems.map((item) => ({ mediaId: item.mediaId, revision: item.revision })),
        });
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
        } else if (res.value.ok) {
          setMessage(
            `${t('batchDone')}: +${res.value.added} / −${res.value.removed} / =${res.value.unchanged}`,
          );
          bumpLocalRefresh();
          await Promise.resolve(onApplied());
        } else {
          setError(describeMutationError(t, res.value));
        }
      } else {
        bumpLocalRefresh();
        await Promise.resolve(onApplied());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (count === 0) {
    return (
      <div data-testid="batch-tag-bar" className={css.stackSm}>
        <div data-testid="batch-tag-bar-compact" className={css.batchBarCompact}>
          <span className={css.muted}>{t('batchCompactHint')}</span>
          <strong data-testid="batch-selected-count" className={css.mutedSm}>
            0 {t('batchSelectedCount')}
          </strong>
        </div>
        {message ? (
          <div role="status" data-testid="batch-result-banner" className={cx(css.banner, css.bannerSuccess)}>
            {message}
          </div>
        ) : null}
        {error ? (
          <div role="alert" data-testid="batch-error-banner" className={cx(css.banner, css.bannerDanger)}>
            {error}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div data-testid="batch-tag-bar" className={cx(css.panelCompact, css.batchBarActive)}>
      <TagQuickBrowser
        t={t}
        mediaLibrary={mediaLibrary}
        topGroups={topGroups}
        refreshToken={(refreshToken ?? 0) + localRefreshToken}
        activeTagIds={activeTagIds}
        selectedTagId={tagId}
        query={query}
        onQueryChange={(next) => {
          setQuery(next);
          setTagId(null);
        }}
        onSelectDropdownTag={(tag) => {
          setTagId(tag.id);
          setQuery(tag.name);
          if (canApply) {
            void applyTagId('add', tag.id);
          }
        }}
        onPickTag={(tag) => {
          if (canApply) {
            void applyTagId('add', tag.id);
          }
        }}
        onCreateTag={(name) => void handleCreateAndAdd(name)}
        placeholder={t('batchTagPlaceholder')}
        noMatchText={t('batchNoMatch')}
        disabled={!canApply}
        quickLabel={t('batchQuickTags')}
        testIdPrefix="batch-tag-browser"
        inputTestId="batch-tag-input"
        dropdownTestId="batch-tag-dropdown"
        optionTestIdPrefix="batch-tag-option-"
        createOptionTestId="batch-create-tag-option"
        quickTagTestIdPrefix="batch-quick-tag-"
        pickerLeading={
          <strong data-testid="batch-selected-count">
            {count} {t('batchSelectedCount')}
          </strong>
        }
        pickerTrailing={
          <>
            <button
              type="button"
              data-testid="batch-add-btn"
              disabled={!canApply || tagId === null}
              onClick={() => {
                if (tagId !== null) void applyTagId('add', tagId);
              }}
              className={cx(css.btn, css.btnPrimary)}
            >
              {busy ? t('batchBusy') : t('batchAddBtn')}
            </button>
            <button
              type="button"
              data-testid="batch-remove-btn"
              disabled={!canApply || tagId === null}
              onClick={() => {
                if (tagId !== null) void applyTagId('remove', tagId);
              }}
              className={css.btn}
            >
              {t('batchRemoveBtn')}
            </button>
            <button
              type="button"
              data-testid="batch-clear-btn"
              disabled={busy || count === 0}
              onClick={onClearSelection}
              className={css.btn}
            >
              {t('batchClear')}
            </button>
          </>
        }
      />

      {assignedTags.length > 0 ? (
        <div className={css.rowTight}>
          <span className={css.mutedSm}>{t('batchAssignedTags')}</span>
          {assignedTags.map((tag) => (
            <button
              key={tag.id}
              type="button"
              data-testid={`batch-assigned-tag-${tag.id}`}
              disabled={!canApply}
              onClick={() => void applyTagId('remove', tag.id)}
              className={cx(css.pillChip, css.pillChipDanger)}
            >
              {tag.name}
              {count > 1 ? ` (${tag.itemCount})` : ''} ×
            </button>
          ))}
        </div>
      ) : null}

      {tooMany ? (
        <div role="alert" data-testid="batch-too-large" className={cx(css.banner, css.bannerDanger)}>
          {t('errBatchTooLarge')} ({MAX_BATCH_MEDIA})
        </div>
      ) : null}
      {message ? (
        <div role="status" data-testid="batch-result-banner" className={cx(css.banner, css.bannerSuccess)}>
          {message}
        </div>
      ) : null}
      {error ? (
        <div role="alert" data-testid="batch-error-banner" className={cx(css.banner, css.bannerDanger)}>
          {error}
        </div>
      ) : null}
    </div>
  );
}
