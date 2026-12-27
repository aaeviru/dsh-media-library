import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BulkTagKindBackfillPreviewSuccess,
  BulkTagKindBackfillSource,
  BulkTagKindBackfillTargetKind,
  TagSummary,
} from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import { describeMutationError } from './mutation-errors.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { TagPicker } from './ui/TagPicker.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import { formatTagKindLabel, getTagBadgeMeta } from './ui/tag-visuals.ts';

type Translate = (key: MediaLibraryKey) => string;

const BULK_BACKFILL_TARGET_KINDS: readonly BulkTagKindBackfillTargetKind[] = ['performer', 'seller', 'studio'];

export interface TagManagementStatusPatch {
  readonly busy?: boolean | undefined;
  readonly message?: string | null | undefined;
  readonly error?: string | null | undefined;
}

export interface BulkTagKindBackfillPanelProps {
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly tags: readonly TagSummary[];
  readonly open: boolean;
  readonly busy: boolean;
  readonly invalidateToken: number;
  readonly onStatus: (status: TagManagementStatusPatch) => void;
  readonly onRefresh: (notifyExternal: boolean) => Promise<void>;
}

/**
 * Previewable bulk `tags.kind` backfill workflow. Stays mounted while `open` is false so form
 * selections survive toggling or sub-tab switches; incrementing `invalidateToken` clears stale previews.
 */
export function BulkTagKindBackfillPanel({
  t,
  mediaLibrary,
  tags,
  open,
  busy,
  invalidateToken,
  onStatus,
  onRefresh,
}: BulkTagKindBackfillPanelProps) {
  const [bulkSource, setBulkSource] = useState<BulkTagKindBackfillSource>('performer_aliases');
  const [bulkParentId, setBulkParentId] = useState<number | null>(null);
  const [bulkParentQuery, setBulkParentQuery] = useState('');
  const [bulkParentPool, setBulkParentPool] = useState<readonly TagSummary[] | null>(null);
  const [bulkTargetKind, setBulkTargetKind] = useState<BulkTagKindBackfillTargetKind>('performer');
  const [bulkIncludeNonCustom, setBulkIncludeNonCustom] = useState(false);
  const [bulkPreview, setBulkPreview] = useState<BulkTagKindBackfillPreviewSuccess | null>(null);
  const bulkPreviewSeqRef = useRef(0);
  const prevInvalidateTokenRef = useRef(invalidateToken);

  const invalidateBulkPreview = useCallback(() => {
    bulkPreviewSeqRef.current += 1;
    setBulkPreview(null);
  }, []);

  useEffect(() => {
    if (prevInvalidateTokenRef.current === invalidateToken) return;
    prevInvalidateTokenRef.current = invalidateToken;
    invalidateBulkPreview();
  }, [invalidateToken, invalidateBulkPreview]);

  useEffect(() => {
    if (!open || bulkSource !== 'parent_descendants') {
      setBulkParentPool(null);
      return;
    }
    let cancelled = false;
    const trimmed = bulkParentQuery.trim();
    const effectiveQuery =
      bulkParentId !== null &&
      (bulkParentPool ?? []).some(
        (tag) => tag.id === bulkParentId && tag.name.toLowerCase() === trimmed.toLowerCase(),
      )
        ? undefined
        : trimmed || undefined;
    void mediaLibrary
      .listTags({ query: effectiveQuery, limit: 50, includeArchived: false })
      .then((res) => {
        if (!cancelled && res.ok) {
          setBulkParentPool(res.value.tags);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mediaLibrary, open, bulkSource, bulkParentQuery, bulkParentId, invalidateToken, tags]);

  const handleBulkBackfillPreview = async () => {
    if (bulkSource === 'parent_descendants' && bulkParentId === null) return;
    const reqSeq = ++bulkPreviewSeqRef.current;
    onStatus({ busy: true, message: null, error: null });
    setBulkPreview(null);
    try {
      const res = await mediaLibrary.previewBulkTagKindBackfill({
        source: bulkSource,
        parentTagId: bulkSource === 'parent_descendants' ? (bulkParentId ?? undefined) : undefined,
        targetKind: bulkSource === 'performer_aliases' ? 'performer' : bulkTargetKind,
        includeNonCustom: bulkIncludeNonCustom,
      });
      if (reqSeq !== bulkPreviewSeqRef.current) return;
      if (!res.ok) onStatus({ error: res.error.message || t('rpcError') });
      else if (res.value.ok) setBulkPreview(res.value);
      else onStatus({ error: describeMutationError(t, res.value) });
    } catch (err) {
      if (reqSeq !== bulkPreviewSeqRef.current) return;
      onStatus({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      onStatus({ busy: false });
    }
  };

  const handleBulkBackfillConfirm = async () => {
    if (!bulkPreview || bulkPreview.changes.length === 0) return;
    onStatus({ busy: true, message: null, error: null });
    try {
      const res = await mediaLibrary.applyBulkTagKindBackfill({
        source: bulkPreview.source,
        parentTagId: bulkPreview.parentTagId ?? undefined,
        targetKind: bulkPreview.targetKind,
        includeNonCustom: bulkPreview.includeNonCustom,
        confirmedTagIds: bulkPreview.changes.map((c) => c.tagId),
        expectedPriorKinds: bulkPreview.changes.map((c) => ({
          tagId: c.tagId,
          currentKind: c.currentKind,
        })),
      });
      if (!res.ok) {
        onStatus({ error: res.error.message || t('rpcError') });
      } else if (!res.value.ok) {
        onStatus({ error: describeMutationError(t, res.value) });
        if (
          res.value.code === 'REVISION_CONFLICT' ||
          res.value.code === 'TAG_ARCHIVED' ||
          res.value.code === 'TAG_NOT_FOUND'
        ) {
          invalidateBulkPreview();
          await onRefresh(false);
        }
      } else {
        const applied = res.value;
        invalidateBulkPreview();
        onStatus({
          message:
            applied.updatedCount > 0
              ? t('tagMgmtBulkDone')
                  .replace('{count}', String(applied.updatedCount))
                  .replace('{kind}', formatTagKindLabel(applied.targetKind, t))
              : t('tagMgmtBulkNoopDone'),
        });
        await onRefresh(true);
      }
    } catch (err) {
      onStatus({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      onStatus({ busy: false });
    }
  };

  const bulkParentCandidates = useMemo(() => {
    const pool = bulkParentPool ?? (bulkParentQuery.trim() ? [] : tags);
    return pool.filter((tag) => !tag.archived);
  }, [bulkParentPool, bulkParentQuery, tags]);

  if (!open) return null;

  return (
    <div data-testid="tagmgmt-bulk-backfill-panel" className={cx(css.panelCompact, css.stackSm)}>
      <strong>{t('tagMgmtBulkBackfillHeading')}</strong>
      <div className={css.mutedSm}>{t('tagMgmtBulkBackfillHint')}</div>

      <div className={css.sortSegmented} data-testid="bulk-backfill-mode-selector">
        <button
          type="button"
          data-testid="bulk-backfill-mode-performer_aliases"
          aria-pressed={bulkSource === 'performer_aliases'}
          disabled={busy}
          onClick={() => {
            setBulkSource('performer_aliases');
            setBulkTargetKind('performer');
            invalidateBulkPreview();
          }}
          className={cx(css.sortSegBtn, bulkSource === 'performer_aliases' && css.sortSegBtnActive)}
        >
          {t('tagMgmtBulkModePerformerAliases')}
        </button>
        <button
          type="button"
          data-testid="bulk-backfill-mode-parent_descendants"
          aria-pressed={bulkSource === 'parent_descendants'}
          disabled={busy}
          onClick={() => {
            setBulkSource('parent_descendants');
            invalidateBulkPreview();
          }}
          className={cx(css.sortSegBtn, bulkSource === 'parent_descendants' && css.sortSegBtnActive)}
        >
          {t('tagMgmtBulkModeParentDescendants')}
        </button>
      </div>

      {bulkSource === 'parent_descendants' ? (
        <div className={css.stackSm}>
          <div className={css.row}>
            <TagPicker
              query={bulkParentQuery}
              onQueryChange={(next) => {
                setBulkParentQuery(next);
                setBulkParentId(null);
                invalidateBulkPreview();
              }}
              candidates={bulkParentCandidates}
              selectedTagId={bulkParentId}
              onSelectTag={(tag) => {
                setBulkParentId(tag.id);
                setBulkParentQuery(tag.name);
                invalidateBulkPreview();
              }}
              getTagBadge={(tag) => getTagBadgeMeta(tag, t)}
              placeholder={t('tagMgmtBulkParentPlaceholder')}
              noMatchText={t('batchNoMatch')}
              disabled={busy}
              ariaLabel={t('tagMgmtBulkParentLabel')}
              inputTestId="bulk-backfill-parent-input"
              dropdownTestId="bulk-backfill-parent-dropdown"
              optionTestIdPrefix="bulk-backfill-parent-option-"
            />
          </div>
          <div className={css.rowTight}>
            <span className={css.mutedSm}>{t('tagMgmtBulkTargetKindLabel')}:</span>
            <div className={css.sortSegmented} data-testid="bulk-backfill-target-selector">
              {BULK_BACKFILL_TARGET_KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  data-testid={`bulk-backfill-target-${kind}`}
                  aria-pressed={bulkTargetKind === kind}
                  disabled={busy}
                  onClick={() => {
                    setBulkTargetKind(kind);
                    invalidateBulkPreview();
                  }}
                  className={cx(css.sortSegBtn, bulkTargetKind === kind && css.sortSegBtnActive)}
                >
                  {formatTagKindLabel(kind, t)} ({kind})
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      <div className={css.rowBetween}>
        <label className={css.checkboxLabel}>
          <input
            type="checkbox"
            data-testid="bulk-backfill-include-non-custom"
            checked={bulkIncludeNonCustom}
            disabled={busy}
            onChange={(e) => {
              setBulkIncludeNonCustom(e.target.checked);
              invalidateBulkPreview();
            }}
          />
          {t('tagMgmtBulkIncludeNonCustom')}
        </label>
        <button
          type="button"
          data-testid="bulk-backfill-preview-btn"
          disabled={busy || (bulkSource === 'parent_descendants' && bulkParentId === null)}
          onClick={() => void handleBulkBackfillPreview()}
          className={cx(css.btn, css.btnPrimary)}
        >
          {t('tagMgmtBulkPreviewBtn')}
        </button>
      </div>

      {bulkPreview ? (
        <div data-testid="bulk-backfill-preview" className={cx(css.stackSm, css.dividerTop)}>
          {bulkPreview.parentTagName ? (
            <div data-testid="bulk-backfill-preview-parent" className={css.mutedSm}>
              {t('tagMgmtBulkParentLabel')}: <strong>{bulkPreview.parentTagName}</strong>
            </div>
          ) : null}
          <div className={css.rowTight}>
            <span>
              {t('tagMgmtBulkPendingSummary')}:{' '}
              <code data-testid="bulk-backfill-pending-count">{bulkPreview.changes.length}</code>
            </span>
            <span>
              {t('tagMgmtBulkMatchingSummary')}:{' '}
              <code data-testid="bulk-backfill-matching-count">{bulkPreview.alreadyMatchingCount}</code>
            </span>
            {bulkPreview.skippedNonCustomCount > 0 ? (
              <span>
                {t('tagMgmtBulkSkippedNonCustom')}:{' '}
                <code data-testid="bulk-backfill-skipped-noncustom-count">
                  {bulkPreview.skippedNonCustomCount}
                </code>
              </span>
            ) : null}
            {bulkPreview.skippedArchivedCount > 0 ? (
              <span>
                {t('tagMgmtBulkSkippedArchived')}:{' '}
                <code data-testid="bulk-backfill-skipped-archived-count">
                  {bulkPreview.skippedArchivedCount}
                </code>
              </span>
            ) : null}
          </div>

          <div className={css.mutedSm}>{t('tagMgmtBulkPreserveNotice')}</div>

          {bulkPreview.changes.length === 0 ? (
            <div data-testid="bulk-backfill-empty-preview" className={css.muted}>
              {t('tagMgmtBulkEmptyPreview')}
            </div>
          ) : (
            <ul data-testid="bulk-backfill-preview-list" className={css.bulkBackfillDiffList}>
              {bulkPreview.changes.map((item) => (
                <li
                  key={item.tagId}
                  data-testid={`bulk-backfill-diff-${item.tagId}`}
                  className={css.bulkBackfillDiffRow}
                >
                  <span>
                    <strong>{item.name}</strong>{' '}
                    {item.isPinnedTopGroup ? (
                      <span className={css.mutedSm}>({t('tagMgmtBulkPinnedUnpinBadge')})</span>
                    ) : null}
                  </span>
                  <code>
                    {item.currentKind} → {item.targetKind}
                  </code>
                </li>
              ))}
            </ul>
          )}

          <div className={css.row}>
            <button
              type="button"
              data-testid="bulk-backfill-confirm-btn"
              disabled={busy || bulkPreview.changes.length === 0}
              onClick={() => void handleBulkBackfillConfirm()}
              className={cx(css.btn, css.btnPrimary)}
            >
              {t('tagMgmtBulkConfirmBtn').replace('{count}', String(bulkPreview.changes.length))}
            </button>
            <button
              type="button"
              data-testid="bulk-backfill-cancel-btn"
              disabled={busy}
              onClick={() => invalidateBulkPreview()}
              className={css.btn}
            >
              {t('tagMgmtBulkCancelBtn')}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
