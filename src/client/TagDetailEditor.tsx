import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MergePreviewSuccess,
  MutationError,
  TagKind,
  TagRelationRef,
  TagSummary,
  TopTagGroup,
} from '../types.ts';
import type { TagManagementStatusPatch } from './BulkTagKindBackfillPanel.tsx';
import type { MediaLibraryKey } from './locales.ts';
import { describeMutationError } from './mutation-errors.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { TagPicker } from './ui/TagPicker.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import { formatTagKindLabel, getTagBadgeMeta } from './ui/tag-visuals.ts';

type Translate = (key: MediaLibraryKey) => string;

const EDITABLE_TAG_KINDS: readonly TagKind[] = ['custom', 'performer', 'seller', 'studio', 'series'];

export interface ArchiveBlacklistRequest {
  readonly tagId: number;
  readonly seq: number;
  readonly consume: () => void;
}

export interface TagDetailMutationOutcome {
  readonly reload?: boolean | undefined;
  readonly notifyExternal?: boolean | undefined;
  readonly invalidateBulk?: boolean | undefined;
  readonly blacklistCount?: number | undefined;
}

export interface TagDetailEditorProps {
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly visible: boolean;
  readonly selected: TagSummary | null;
  readonly tags: readonly TagSummary[];
  readonly topGroups: readonly TopTagGroup[];
  readonly busy: boolean;
  readonly degraded: boolean;
  readonly archiveBlacklistRequest?: ArchiveBlacklistRequest | null | undefined;
  readonly onStatus: (patch: TagManagementStatusPatch) => void;
  readonly onMutated: (outcome?: TagDetailMutationOutcome) => Promise<void>;
  readonly onJumpToTag: (ref: TagRelationRef) => void;
}

/**
 * Single-tag detail editor. Stays mounted while `visible` is false so in-progress form edits and
 * merge previews survive switching to the Blacklist sub-tab and returning.
 */
export function TagDetailEditor({
  t,
  mediaLibrary,
  visible,
  selected,
  tags,
  topGroups,
  busy,
  degraded,
  archiveBlacklistRequest,
  onStatus,
  onMutated,
  onJumpToTag,
}: TagDetailEditorProps) {
  const [renameValue, setRenameValue] = useState(selected?.name ?? '');
  const [aliasValue, setAliasValue] = useState('');
  const [mergeSourceId, setMergeSourceId] = useState<number | null>(null);
  const [mergeQuery, setMergeQuery] = useState('');
  const [parentCandidateId, setParentCandidateId] = useState<number | null>(null);
  const [parentQuery, setParentQuery] = useState('');
  const [parentOptionPool, setParentOptionPool] = useState<readonly TagSummary[] | null>(null);
  const [preview, setPreview] = useState<MergePreviewSuccess | null>(null);
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const [confirmingArchiveBlacklistTagId, setConfirmingArchiveBlacklistTagId] = useState<number | null>(null);
  const [detachOnArchiveBlacklist, setDetachOnArchiveBlacklist] = useState(true);
  const lastHandledArchiveBlacklistSeqRef = useRef(0);
  const selectedId = selected?.id ?? null;

  useEffect(() => {
    setAliasValue('');
    setPreview(null);
    setMergeSourceId(null);
    setMergeQuery('');
    setParentCandidateId(null);
    setParentQuery('');
    setConfirmingArchive(false);
    setConfirmingArchiveBlacklistTagId((cur) => (cur === selectedId ? cur : null));
    setDetachOnArchiveBlacklist(true);
  }, [selectedId]);

  useEffect(() => {
    if (
      !archiveBlacklistRequest ||
      archiveBlacklistRequest.tagId !== selectedId ||
      archiveBlacklistRequest.seq <= lastHandledArchiveBlacklistSeqRef.current
    ) {
      return;
    }
    lastHandledArchiveBlacklistSeqRef.current = archiveBlacklistRequest.seq;
    setConfirmingArchive(false);
    setDetachOnArchiveBlacklist(true);
    setConfirmingArchiveBlacklistTagId(archiveBlacklistRequest.tagId);
    archiveBlacklistRequest.consume();
  }, [archiveBlacklistRequest, selectedId]);

  useEffect(() => {
    setRenameValue(selected?.name ?? '');
  }, [selected?.id, selected?.name]);

  useEffect(() => {
    if (!selected || selected.archived) {
      setParentOptionPool(null);
      return;
    }
    let cancelled = false;
    const trimmed = parentQuery.trim();
    const effectiveQuery =
      parentCandidateId !== null &&
      (parentOptionPool ?? []).some(
        (tag) => tag.id === parentCandidateId && tag.name.toLowerCase() === trimmed.toLowerCase(),
      )
        ? undefined
        : trimmed || undefined;
    void mediaLibrary
      .listTags({ query: effectiveQuery, limit: 50, includeArchived: false })
      .then((res) => {
        if (!cancelled && res.ok) {
          setParentOptionPool(res.value.tags);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [mediaLibrary, selected?.id, selected?.archived, selected?.revision, parentQuery]);

  const runMutation = useCallback(
    async (
      call: () => Promise<
        | { readonly ok: true; readonly value: { readonly ok: true } | MutationError }
        | { readonly ok: false; readonly error: { readonly message: string } }
      >,
      successMessage: string,
      after?: (value: Record<string, unknown>) => void,
    ) => {
      onStatus({ busy: true, message: null, error: null });
      try {
        const res = await call();
        if (!res.ok) {
          onStatus({ error: res.error.message || t('rpcError') });
          return;
        }
        const value = res.value;
        if (value.ok) {
          onStatus({ message: successMessage });
          after?.(value as unknown as Record<string, unknown>);
          await onMutated({ reload: true, notifyExternal: true, invalidateBulk: true });
        } else {
          onStatus({ error: describeMutationError(t, value) });
          await onMutated({ reload: true });
        }
      } catch (err) {
        onStatus({ error: err instanceof Error ? err.message : String(err) });
      } finally {
        onStatus({ busy: false });
      }
    },
    [onStatus, onMutated, t],
  );

  const handleRename = () => {
    if (!selected) return;
    return runMutation(
      () => mediaLibrary.renameTag({ tagId: selected.id, name: renameValue, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handleAddAlias = () => {
    if (!selected) return;
    return runMutation(
      () => mediaLibrary.addAlias({ tagId: selected.id, alias: aliasValue, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
      () => setAliasValue(''),
    );
  };

  const handleRemoveAlias = (alias: string) => {
    if (!selected) return;
    return runMutation(
      () => mediaLibrary.removeAlias({ tagId: selected.id, alias, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handleAddParent = () => {
    if (!selected || parentCandidateId === null) return;
    return runMutation(
      () =>
        mediaLibrary.addTagParent({
          tagId: selected.id,
          parentTagId: parentCandidateId,
          expectedRevision: selected.revision,
        }),
      t('tagMgmtSaved'),
      () => {
        setParentCandidateId(null);
        setParentQuery('');
      },
    );
  };

  const handleRemoveParent = (parentTagId: number) => {
    if (!selected) return;
    return runMutation(
      () =>
        mediaLibrary.removeTagParent({
          tagId: selected.id,
          parentTagId,
          expectedRevision: selected.revision,
        }),
      t('tagMgmtSaved'),
    );
  };

  const handleUpdateKind = (nextKind: TagKind) => {
    if (!selected || (selected.kind ?? 'custom') === nextKind) return;
    return runMutation(
      () =>
        mediaLibrary.updateTagKind({
          tagId: selected.id,
          kind: nextKind,
          expectedRevision: selected.revision,
        }),
      t('tagMgmtSaved'),
    );
  };

  const handleToggleTopGroup = (nextPinned: boolean) => {
    if (!selected) return;
    return runMutation(
      () =>
        mediaLibrary.setTagTopGroup({
          tagId: selected.id,
          pinned: nextPinned,
          expectedRevision: selected.revision,
        }),
      t('tagMgmtSaved'),
    );
  };

  const handleMoveTopGroup = (groupKey: string, delta: -1 | 1) => {
    const idx = topGroups.findIndex((g) => g.groupKey === groupKey);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= topGroups.length) return;
    const keys = topGroups.map((g) => g.groupKey);
    const [moved] = keys.splice(idx, 1);
    keys.splice(nextIdx, 0, moved!);
    return runMutation(() => mediaLibrary.reorderTopTagGroups({ groupKeys: keys }), t('tagMgmtSaved'));
  };

  const handleArchive = () => {
    if (!selected) return;
    setConfirmingArchive(false);
    setConfirmingArchiveBlacklistTagId((cur) => (cur === selected.id ? cur : null));
    setDetachOnArchiveBlacklist(true);
    return runMutation(
      () => mediaLibrary.archiveTag({ tagId: selected.id, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handleArchiveAndBlacklist = async () => {
    if (!selected || typeof mediaLibrary.archiveAndBlacklistTag !== 'function') return;
    onStatus({ busy: true, message: null, error: null });
    try {
      const res = await mediaLibrary.archiveAndBlacklistTag({
        tagId: selected.id,
        expectedRevision: selected.revision,
        detachFromMedia: selected.mediaCount > 0 ? detachOnArchiveBlacklist : false,
      });
      if (!res.ok) {
        onStatus({ error: res.error.message || t('rpcError') });
      } else if (res.value.ok) {
        setConfirmingArchiveBlacklistTagId(null);
        onStatus({ message: `${t('tagMgmtArchiveBlacklistDone')}: ${selected.name}` });
        await onMutated({
          reload: true,
          notifyExternal: true,
          invalidateBulk: true,
          blacklistCount: res.value.entries.length,
        });
      } else {
        onStatus({ error: describeMutationError(t, res.value) });
      }
    } catch (err) {
      onStatus({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      onStatus({ busy: false });
    }
  };

  const handleBlacklistArchivedTag = async () => {
    if (!selected || typeof mediaLibrary.addTagBlacklistEntries !== 'function') return;
    onStatus({ busy: true, message: null, error: null });
    try {
      const res = await mediaLibrary.addTagBlacklistEntries({ names: [selected.name] });
      if (!res.ok) {
        onStatus({ error: res.error.message || t('rpcError') });
      } else if (res.value.ok) {
        onStatus({ message: `${t('blacklistAddedPrefix')}: ${res.value.addedCount}` });
        await onMutated({ blacklistCount: res.value.entries.length });
      } else {
        onStatus({ error: res.value.message });
      }
    } catch (err) {
      onStatus({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      onStatus({ busy: false });
    }
  };

  const handleRestore = () => {
    if (!selected) return;
    return runMutation(
      () => mediaLibrary.restoreTag({ tagId: selected.id, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handlePreview = async () => {
    if (!selected || mergeSourceId === null) return;
    onStatus({ busy: true, message: null, error: null });
    setPreview(null);
    try {
      const res = await mediaLibrary.previewMerge({ targetTagId: selected.id, sourceTagId: mergeSourceId });
      if (!res.ok) onStatus({ error: res.error.message || t('rpcError') });
      else if (res.value.ok) setPreview(res.value);
      else onStatus({ error: describeMutationError(t, res.value) });
    } catch (err) {
      onStatus({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      onStatus({ busy: false });
    }
  };

  const handleMergeConfirm = () => {
    if (!preview) return;
    return runMutation(
      () =>
        mediaLibrary.mergeTags({
          targetTagId: preview.targetTagId,
          sourceTagId: preview.sourceTagId,
          expectedTargetRevision: preview.targetRevision,
          expectedSourceRevision: preview.sourceRevision,
        }),
      t('tagMgmtMergeDone'),
      () => {
        setPreview(null);
        setMergeSourceId(null);
        setMergeQuery('');
      },
    );
  };

  const parentCandidates = useMemo(() => {
    if (!selected || selected.archived) return [];
    const attached = new Set(selected.parentIds ?? selected.parents?.map((p) => p.id) ?? []);
    const pool = parentOptionPool ?? (parentQuery.trim() ? [] : tags);
    return pool.filter((tag) => !tag.archived && tag.id !== selected.id && !attached.has(tag.id));
  }, [parentOptionPool, parentQuery, tags, selected]);

  const mergeCandidates = useMemo(() => {
    const active = tags.filter((tag) => !tag.archived && tag.id !== selectedId);
    const trimmed = mergeQuery.trim().toLowerCase();
    if (!trimmed) return active;
    const selectedSource = active.find((tag) => tag.id === mergeSourceId);
    if (selectedSource && trimmed === selectedSource.name.toLowerCase()) {
      return active;
    }
    return active.filter(
      (tag) =>
        tag.name.toLowerCase().includes(trimmed) ||
        String(tag.id) === trimmed.replace(/^#/, '') ||
        tag.aliases.some((alias) => alias.toLowerCase().includes(trimmed)),
    );
  }, [tags, selectedId, mergeQuery, mergeSourceId]);

  if (!visible || !selected) return null;

  const pinnedIdx = topGroups.findIndex((g) => g.type === 'category' && g.tagId === selected.id);
  const pinnedGroup = pinnedIdx >= 0 ? topGroups[pinnedIdx]! : null;
  const showTopGroupCard =
    !selected.archived &&
    selected.kind !== 'performer' &&
    selected.kind !== 'seller' &&
    selected.kind !== 'studio';

  return (
    <div data-testid="tagmgmt-detail" className={cx(css.stackMd, css.dividerTop)}>
      <div>
        <strong>{t('tagMgmtSelectedHeading')}:</strong>{' '}
        <span data-testid="tagmgmt-selected-name">{selected.name}</span>{' '}
        <code data-testid="tagmgmt-selected-revision">r{selected.revision}</code>
      </div>

      <div className={css.row}>
        <input
          type="text"
          data-testid="tagmgmt-rename-input"
          value={renameValue}
          disabled={selected.archived}
          onChange={(e) => setRenameValue(e.target.value)}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid="tagmgmt-rename-btn"
          disabled={busy || selected.archived || !renameValue.trim()}
          onClick={() => void handleRename()}
          className={css.btn}
        >
          {t('tagMgmtRenameBtn')}
        </button>
        {selected.archived ? (
          <span className={css.rowTight}>
            <button
              type="button"
              data-testid="tagmgmt-restore-btn"
              disabled={busy}
              onClick={() => void handleRestore()}
              className={css.btn}
            >
              {t('tagMgmtRestoreBtn')}
            </button>
            {typeof mediaLibrary.addTagBlacklistEntries === 'function' ? (
              <button
                type="button"
                data-testid="tagmgmt-blacklist-archived-btn"
                disabled={busy || degraded}
                onClick={() => void handleBlacklistArchivedTag()}
                className={css.btn}
              >
                {t('tagMgmtBlacklistArchivedBtn')}
              </button>
            ) : null}
          </span>
        ) : confirmingArchive ? (
          <span className={css.rowTight}>
            <button
              type="button"
              data-testid="tagmgmt-archive-confirm-btn"
              disabled={busy}
              onClick={() => void handleArchive()}
              className={cx(css.btn, css.btnDanger)}
            >
              {t('tagMgmtArchiveConfirmBtn')}
            </button>
            <button
              type="button"
              data-testid="tagmgmt-archive-cancel-btn"
              disabled={busy}
              onClick={() => setConfirmingArchive(false)}
              className={css.btn}
            >
              {t('tagMgmtArchiveCancelBtn')}
            </button>
          </span>
        ) : confirmingArchiveBlacklistTagId === selected.id ? null : (
          <span className={css.rowTight}>
            <button
              type="button"
              data-testid="tagmgmt-archive-btn"
              disabled={busy}
              onClick={() => {
                setConfirmingArchiveBlacklistTagId(null);
                setConfirmingArchive(true);
              }}
              className={cx(css.btn, css.btnDanger)}
            >
              {t('tagMgmtArchiveBtn')}
            </button>
            {typeof mediaLibrary.archiveAndBlacklistTag === 'function' ? (
              <button
                type="button"
                data-testid="tagmgmt-archive-blacklist-btn"
                disabled={busy || degraded}
                onClick={() => {
                  setConfirmingArchive(false);
                  setDetachOnArchiveBlacklist(true);
                  setConfirmingArchiveBlacklistTagId(selected.id);
                }}
                className={cx(css.btn, css.btnDanger)}
              >
                {t('tagMgmtArchiveBlacklistBtn')}
              </button>
            ) : null}
          </span>
        )}
      </div>

      {confirmingArchiveBlacklistTagId === selected.id && !selected.archived ? (
        <div
          role="alert"
          data-testid="tagmgmt-archive-blacklist-confirm"
          className={cx(css.banner, css.bannerDanger, css.stackSm)}
        >
          <div>{t('tagMgmtArchiveBlacklistConfirmTitle')}</div>
          {(selected.activeDescendantCount ?? 0) > 0 ? (
            <div data-testid="tagmgmt-archive-descendant-warning" className={css.mutedSm}>
              {t('tagMgmtArchiveDescendantWarning').replace(
                '{count}',
                String(selected.activeDescendantCount ?? 0),
              )}
            </div>
          ) : null}
          {selected.mediaCount > 0 ? (
            <label className={css.checkboxLabel}>
              <input
                type="checkbox"
                data-testid="tagmgmt-archive-blacklist-detach-checkbox"
                checked={detachOnArchiveBlacklist}
                disabled={busy}
                onChange={(e) => setDetachOnArchiveBlacklist(e.target.checked)}
              />
              {t('tagMgmtArchiveBlacklistDetachLabel').replace(
                '{count}',
                String(selected.mediaCount),
              )}
            </label>
          ) : null}
          <div className={css.rowTight}>
            <button
              type="button"
              data-testid="tagmgmt-archive-blacklist-confirm-btn"
              disabled={busy || degraded}
              onClick={() => void handleArchiveAndBlacklist()}
              className={cx(css.btn, css.btnDanger)}
            >
              {t('tagMgmtArchiveBlacklistConfirmBtn')}
            </button>
            <button
              type="button"
              data-testid="tagmgmt-archive-blacklist-cancel-btn"
              disabled={busy}
              onClick={() => setConfirmingArchiveBlacklistTagId(null)}
              className={css.btn}
            >
              {t('tagMgmtArchiveCancelBtn')}
            </button>
          </div>
        </div>
      ) : null}

      {confirmingArchive && !selected.archived && (selected.activeDescendantCount ?? 0) > 0 ? (
        <div
          role="alert"
          data-testid="tagmgmt-archive-descendant-warning"
          className={cx(css.banner, css.bannerWarn)}
        >
          {t('tagMgmtArchiveDescendantWarning').replace(
            '{count}',
            String(selected.activeDescendantCount ?? 0),
          )}
        </div>
      ) : null}

      {!selected.archived ? (
        <div className={css.stackSm}>
          <strong>{t('tagMgmtKindHeading')}</strong>
          <div data-testid="tagmgmt-kind-selector" className={css.sortSegmented}>
            {EDITABLE_TAG_KINDS.map((kind) => {
              const isCurrent = (selected.kind ?? 'custom') === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  data-testid={`tagmgmt-kind-btn-${kind}`}
                  aria-pressed={isCurrent}
                  disabled={busy}
                  onClick={() => void handleUpdateKind(kind)}
                  className={cx(css.sortSegBtn, isCurrent && css.sortSegBtnActive)}
                >
                  {formatTagKindLabel(kind, t)} ({kind})
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {showTopGroupCard ? (
        <div data-testid="tagmgmt-topgroup-card" className={cx(css.rowBetween, css.topGroupCard)}>
          <div>
            <strong>{t('tagMgmtTopGroupHeading')}</strong>
            <div className={css.mutedSm}>
              {pinnedGroup
                ? t('tagMgmtTopGroupPinnedHint').replace('{rank}', String(pinnedIdx + 1))
                : t('tagMgmtTopGroupUnpinnedHint')}
            </div>
          </div>
          <div className={css.rowTight}>
            {pinnedGroup ? (
              <>
                <button
                  type="button"
                  data-testid="tagmgmt-topgroup-move-up"
                  disabled={busy || pinnedIdx <= 0}
                  onClick={() => void handleMoveTopGroup(pinnedGroup.groupKey, -1)}
                  className={cx(css.btn, css.btnSm)}
                >
                  {t('tagMgmtTopGroupMoveUp')}
                </button>
                <button
                  type="button"
                  data-testid="tagmgmt-topgroup-move-down"
                  disabled={busy || pinnedIdx >= topGroups.length - 1}
                  onClick={() => void handleMoveTopGroup(pinnedGroup.groupKey, 1)}
                  className={cx(css.btn, css.btnSm)}
                >
                  {t('tagMgmtTopGroupMoveDown')}
                </button>
              </>
            ) : null}
            <button
              type="button"
              data-testid="tagmgmt-topgroup-toggle-btn"
              disabled={busy}
              onClick={() => void handleToggleTopGroup(!pinnedGroup)}
              className={cx(css.btn, css.btnSm, pinnedGroup && css.btnPrimary)}
            >
              {pinnedGroup ? t('tagMgmtTopGroupPinnedBtn') : t('tagMgmtTopGroupPinBtn')}
            </button>
          </div>
        </div>
      ) : null}

      <div className={css.rowTight}>
        {selected.aliases.length === 0 ? (
          <span className={css.muted}>{t('tagMgmtNoAliases')}</span>
        ) : (
          selected.aliases.map((alias, index) => (
            <span
              key={`${alias}-${index}`}
              data-testid={`tagmgmt-alias-${index}`}
              className={cx(css.pillChip, css.pillChipStatic)}
            >
              {alias}{' '}
              <button
                type="button"
                aria-label={`${t('tagMgmtRemoveAliasBtn')}: ${alias}`}
                data-testid={`tagmgmt-alias-remove-${index}`}
                disabled={busy}
                onClick={() => void handleRemoveAlias(alias)}
                className={css.chipRemoveBtn}
              >
                ×
              </button>
            </span>
          ))
        )}
      </div>
      <div className={css.row}>
        <input
          type="text"
          data-testid="tagmgmt-alias-input"
          value={aliasValue}
          disabled={selected.archived}
          onChange={(e) => setAliasValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !busy && aliasValue.trim()) void handleAddAlias();
          }}
          placeholder={t('tagMgmtAliasPlaceholder')}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid="tagmgmt-alias-add-btn"
          disabled={busy || selected.archived || !aliasValue.trim()}
          onClick={() => void handleAddAlias()}
          className={css.btn}
        >
          {t('tagMgmtAddAliasBtn')}
        </button>
      </div>

      <div data-testid="tagmgmt-parents-section" className={css.stackSm}>
        <strong>{t('tagMgmtParentsHeading')}</strong>
        <div className={css.rowTight}>
          {(selected.parents ?? []).length === 0 ? (
            <span className={css.muted}>{t('tagMgmtNoParents')}</span>
          ) : (
            (selected.parents ?? []).map((parent) => (
              <span
                key={parent.id}
                data-testid={`tagmgmt-parent-${parent.id}`}
                className={cx(css.pillChip, css.pillChipStatic, parent.archived && css.listRowArchived)}
              >
                <button
                  type="button"
                  data-testid={`tagmgmt-parent-jump-${parent.id}`}
                  onClick={() => onJumpToTag(parent)}
                  className={css.chipLabelBtn}
                >
                  {parent.name}
                  {parent.archived ? ` ${t('tagMgmtArchivedBadge')}` : ''}
                </button>
                {!selected.archived && !parent.archived ? (
                  <button
                    type="button"
                    aria-label={`${t('tagMgmtRemoveParentBtn')}: ${parent.name}`}
                    data-testid={`tagmgmt-parent-remove-${parent.id}`}
                    disabled={busy}
                    onClick={() => void handleRemoveParent(parent.id)}
                    className={css.chipRemoveBtn}
                  >
                    ×
                  </button>
                ) : null}
              </span>
            ))
          )}
        </div>
        {!selected.archived ? (
          <div className={css.row}>
            <TagPicker
              query={parentQuery}
              onQueryChange={(next) => {
                setParentQuery(next);
                setParentCandidateId(null);
              }}
              candidates={parentCandidates}
              selectedTagId={parentCandidateId}
              onSelectTag={(tag) => {
                setParentCandidateId(tag.id);
                setParentQuery(tag.name);
              }}
              getTagBadge={(tag) => getTagBadgeMeta(tag, t)}
              placeholder={t('tagMgmtPickParent')}
              noMatchText={t('batchNoMatch')}
              disabled={busy}
              ariaLabel={t('tagMgmtParentPickerLabel')}
              inputTestId="tagmgmt-parent-picker-input"
              dropdownTestId="tagmgmt-parent-picker-dropdown"
              optionTestIdPrefix="tagmgmt-parent-picker-option-"
            />
            <button
              type="button"
              data-testid="tagmgmt-parent-add-btn"
              disabled={busy || parentCandidateId === null}
              onClick={() => void handleAddParent()}
              className={css.btn}
            >
              {t('tagMgmtAddParentBtn')}
            </button>
          </div>
        ) : null}
      </div>

      <div data-testid="tagmgmt-children-section" className={css.stackSm}>
        <div className={css.rowTight}>
          <strong>{t('tagMgmtChildrenHeading')}</strong>
          {(selected.activeDescendantCount ?? 0) > 0 ? (
            <span data-testid="tagmgmt-descendant-count" className={css.subCountBadge}>
              {t('tagDescendantCountHint').replace('{count}', String(selected.activeDescendantCount ?? 0))}
            </span>
          ) : null}
        </div>
        <div className={css.rowTight}>
          {(selected.children ?? []).length === 0 ? (
            <span className={css.muted}>{t('tagMgmtNoChildren')}</span>
          ) : (
            (selected.children ?? []).map((child) => (
              <button
                key={child.id}
                type="button"
                data-testid={`tagmgmt-child-${child.id}`}
                onClick={() => onJumpToTag(child)}
                className={cx(css.pillChip, child.archived && css.listRowArchived)}
              >
                {child.name}
                {child.archived ? ` ${t('tagMgmtArchivedBadge')}` : ''}
              </button>
            ))
          )}
        </div>
      </div>

      {!selected.archived ? (
        <div className={css.stack}>
          <strong>{t('tagMgmtMergeHeading')}</strong>
          <div className={css.row}>
            <TagPicker
              query={mergeQuery}
              onQueryChange={(next) => {
                setMergeQuery(next);
                if (!next.trim()) {
                  setMergeSourceId(null);
                  setPreview(null);
                }
              }}
              candidates={mergeCandidates}
              selectedTagId={mergeSourceId}
              onSelectTag={(tag) => {
                setMergeSourceId(tag.id);
                setMergeQuery(tag.name);
                setPreview(null);
              }}
              getTagBadge={(tag) => getTagBadgeMeta(tag, t)}
              placeholder={t('tagMgmtMergePickSource')}
              noMatchText={t('batchNoMatch')}
              disabled={busy}
              ariaLabel={t('tagMgmtMergeSourceLabel')}
              inputTestId="tagmgmt-merge-source-select"
              dropdownTestId="tagmgmt-merge-source-dropdown"
              optionTestIdPrefix="tagmgmt-merge-source-option-"
            />
            <button
              type="button"
              data-testid="tagmgmt-merge-preview-btn"
              disabled={busy || mergeSourceId === null}
              onClick={() => void handlePreview()}
              className={css.btn}
            >
              {t('tagMgmtMergePreviewBtn')}
            </button>
          </div>
          {preview ? (
            <div data-testid="tagmgmt-merge-preview" className={cx(css.panelCompact, css.stackSm)}>
              <div>
                {t('tagMgmtPreviewAffected')}: <code data-testid="preview-affected">{preview.affectedMedia}</code>
              </div>
              <div>
                {t('tagMgmtPreviewDeduped')}: <code data-testid="preview-deduped">{preview.dedupedMedia}</code>
              </div>
              <div>
                {t('tagMgmtPreviewAliasesMigrated')}:{' '}
                <code data-testid="preview-aliases-migrated">{preview.aliasesMigrated}</code>
              </div>
              <div>
                {t('tagMgmtPreviewAliasesConflicting')}:{' '}
                <code data-testid="preview-aliases-conflicting">{preview.aliasesConflicting}</code>
              </div>
              <div>
                {t('tagMgmtPreviewEdges')}: <code data-testid="preview-edges">{preview.parentEdgesMigrated}</code>
              </div>
              {preview.wouldCreateCycle ? (
                <div role="alert" data-testid="preview-cycle-warning" className={cx(css.banner, css.bannerDanger)}>
                  {t('errMergeCycle')}
                </div>
              ) : null}
              <div className={css.row}>
                <button
                  type="button"
                  data-testid="tagmgmt-merge-confirm-btn"
                  disabled={busy || preview.wouldCreateCycle}
                  onClick={() => void handleMergeConfirm()}
                  className={cx(css.btn, css.btnDanger)}
                >
                  {t('tagMgmtMergeConfirmBtn')}
                </button>
                <button
                  type="button"
                  data-testid="tagmgmt-merge-cancel-btn"
                  onClick={() => setPreview(null)}
                  className={css.btn}
                >
                  {t('tagMgmtMergeCancelBtn')}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
