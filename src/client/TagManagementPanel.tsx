import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  MergePreviewSuccess,
  MutationError,
  MutationErrorCode,
  TagRelationRef,
  TagSummary,
} from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { TagPicker } from './ui/TagPicker.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';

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

/** Shared by the tag panel and the batch bar. All values are rendered as React text (never HTML). */
export function describeMutationError(t: Translate, error: MutationError): string {
  const key = ERROR_KEYS[error.code];
  const label = key ? t(key) : t('errGeneric');
  return `[${error.code}] ${label} — ${error.message}`;
}

export function TagManagementPanel({
  t,
  mediaLibrary,
  onChanged,
}: {
  t: Translate;
  mediaLibrary: MediaLibraryNamespace;
  onChanged: () => Promise<void> | void;
}) {
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [tags, setTags] = useState<readonly TagSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detachedSelected, setDetachedSelected] = useState<TagSummary | null>(null);

  const [createName, setCreateName] = useState('');
  const [renameValue, setRenameValue] = useState('');
  const [aliasValue, setAliasValue] = useState('');
  const [mergeSourceId, setMergeSourceId] = useState<number | null>(null);
  const [mergeQuery, setMergeQuery] = useState('');
  const [parentCandidateId, setParentCandidateId] = useState<number | null>(null);
  const [parentQuery, setParentQuery] = useState('');
  const [parentOptionPool, setParentOptionPool] = useState<readonly TagSummary[] | null>(null);
  const [preview, setPreview] = useState<MergePreviewSuccess | null>(null);
  const [confirmingArchive, setConfirmingArchive] = useState(false);

  const selectedInPage = tags.find((tag) => tag.id === selectedId) ?? null;
  const selected = selectedInPage ?? (detachedSelected?.id === selectedId ? detachedSelected : null);

  const reload = useCallback(async () => {
    try {
      const res = await mediaLibrary.listTags({
        query: query.trim() || undefined,
        limit: 200,
        includeArchived: showArchived,
      });
      if (res.ok) {
        const nextTags = res.value.tags;
        setTags(nextTags);
        if (selectedId !== null && !nextTags.some((tag) => tag.id === selectedId)) {
          const singleRes = await mediaLibrary.listTags({
            tagIds: [selectedId],
            limit: 1,
            includeArchived: true,
          });
          if (singleRes.ok) {
            setDetachedSelected(singleRes.value.tags[0] ?? null);
          }
        } else {
          setDetachedSelected(null);
        }
      } else {
        setError(res.error.message || t('rpcError'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [mediaLibrary, query, showArchived, selectedId, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (selectedId === null || selectedInPage) {
      setDetachedSelected(null);
      return;
    }
    let cancelled = false;
    void mediaLibrary
      .listTags({ tagIds: [selectedId], limit: 1, includeArchived: true })
      .then((res) => {
        if (!cancelled && res.ok) {
          setDetachedSelected(res.value.tags[0] ?? null);
        }
      })
      .catch(() => {
        // Non-fatal fallback lookup
      });
    return () => {
      cancelled = true;
    };
  }, [mediaLibrary, selectedId, selectedInPage]);

  useEffect(() => {
    setAliasValue('');
    setPreview(null);
    setMergeSourceId(null);
    setMergeQuery('');
    setParentCandidateId(null);
    setParentQuery('');
    setConfirmingArchive(false);
  }, [selectedId]);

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
      (parentOptionPool ?? []).some((tag) => tag.id === parentCandidateId && tag.name.toLowerCase() === trimmed.toLowerCase())
        ? undefined
        : trimmed || undefined;
    void mediaLibrary
      .listTags({ query: effectiveQuery, limit: 50, includeArchived: false })
      .then((res) => {
        if (!cancelled && res.ok) {
          setParentOptionPool(res.value.tags);
        }
      })
      .catch(() => {
        // Non-fatal picker autocomplete error
      });
    return () => {
      cancelled = true;
    };
  }, [mediaLibrary, selected?.id, selected?.archived, selected?.revision, parentQuery]);

  /** Run one Host write; surfaces structured errors and refreshes on conflict. */
  const run = useCallback(
    async (
      call: () => Promise<
        | { ok: true; value: { ok: true } | MutationError }
        | { ok: false; error: { message: string } }
      >,
      successMessage: string,
      after?: (value: Record<string, unknown>) => void,
    ) => {
      setBusy(true);
      setMessage(null);
      setError(null);
      try {
        const res = await call();
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
          return;
        }
        const value = res.value;
        if (value.ok) {
          setMessage(successMessage);
          after?.(value as unknown as Record<string, unknown>);
          await Promise.resolve(onChanged());
        } else {
          setError(describeMutationError(t, value));
        }
        await reload();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [onChanged, reload, t],
  );

  const handleCreate = () =>
    run(
      () => mediaLibrary.createTag({ name: createName }),
      t('tagMgmtSaved'),
      (value) => {
        setCreateName('');
        if (typeof value.tagId === 'number') setSelectedId(value.tagId);
      },
    );

  const handleRename = () => {
    if (!selected) return;
    return run(
      () => mediaLibrary.renameTag({ tagId: selected.id, name: renameValue, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handleAddAlias = () => {
    if (!selected) return;
    return run(
      () => mediaLibrary.addAlias({ tagId: selected.id, alias: aliasValue, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
      () => setAliasValue(''),
    );
  };

  const handleRemoveAlias = (alias: string) => {
    if (!selected) return;
    return run(
      () => mediaLibrary.removeAlias({ tagId: selected.id, alias, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handleAddParent = () => {
    if (!selected || parentCandidateId === null) return;
    return run(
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
    return run(
      () =>
        mediaLibrary.removeTagParent({
          tagId: selected.id,
          parentTagId,
          expectedRevision: selected.revision,
        }),
      t('tagMgmtSaved'),
    );
  };

  const handleJumpToTag = (ref: TagRelationRef) => {
    if (ref.archived && !showArchived) setShowArchived(true);
    setSelectedId(ref.id);
  };

  const handleArchive = () => {
    if (!selected) return;
    setConfirmingArchive(false);
    return run(
      () => mediaLibrary.archiveTag({ tagId: selected.id, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handleRestore = () => {
    if (!selected) return;
    return run(
      () => mediaLibrary.restoreTag({ tagId: selected.id, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handlePreview = async () => {
    if (!selected || mergeSourceId === null) return;
    setBusy(true);
    setMessage(null);
    setError(null);
    setPreview(null);
    try {
      const res = await mediaLibrary.previewMerge({ targetTagId: selected.id, sourceTagId: mergeSourceId });
      if (!res.ok) setError(res.error.message || t('rpcError'));
      else if (res.value.ok) setPreview(res.value);
      else setError(describeMutationError(t, res.value));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleMergeConfirm = () => {
    if (!preview) return;
    return run(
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

  return (
    <section data-testid="tag-management-panel" className={css.panel}>
      <h3 className={css.sectionTitle}>{t('tagMgmtHeading')}</h3>

      <div className={css.row}>
        <input
          type="text"
          data-testid="tagmgmt-create-input"
          value={createName}
          onChange={(e) => setCreateName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !busy) void handleCreate();
          }}
          placeholder={t('tagMgmtCreatePlaceholder')}
          className={cx(css.control, css.controlFlex)}
        />
        <button
          type="button"
          data-testid="tagmgmt-create-btn"
          disabled={busy || !createName.trim()}
          onClick={() => void handleCreate()}
          className={cx(css.btn, css.btnPrimary)}
        >
          {t('tagMgmtCreateBtn')}
        </button>
      </div>

      {busy ? (
        <div data-testid="tagmgmt-busy" className={css.muted}>
          {t('tagMgmtBusy')}
        </div>
      ) : null}
      {message ? (
        <div role="status" data-testid="tagmgmt-message" className={cx(css.banner, css.bannerSuccess)}>
          {message}
        </div>
      ) : null}
      {error ? (
        <div role="alert" data-testid="tagmgmt-error" className={cx(css.banner, css.bannerDanger)}>
          {error}
        </div>
      ) : null}

      <div className={css.row}>
        <input
          type="text"
          data-testid="tagmgmt-filter-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('tagMgmtFilterPlaceholder')}
          className={cx(css.control, css.controlFlex)}
        />
        <label className={css.checkboxLabel}>
          <input
            type="checkbox"
            data-testid="tagmgmt-show-archived"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
          />
          {t('tagMgmtShowArchived')}
        </label>
      </div>

      {!loaded ? (
        <div data-testid="tagmgmt-loading" className={css.muted}>
          {t('tagMgmtLoading')}
        </div>
      ) : tags.length === 0 ? (
        <div data-testid="tagmgmt-empty" className={css.emptyBox}>
          {t('tagMgmtEmpty')}
        </div>
      ) : (
        <ul data-testid="tagmgmt-list" className={css.scrollList}>
          {tags.map((tag) => (
            <li key={tag.id}>
              <button
                type="button"
                data-testid={`tagmgmt-row-${tag.id}`}
                aria-pressed={tag.id === selectedId}
                onClick={() => setSelectedId(tag.id)}
                className={cx(
                  css.listRowBtn,
                  tag.id === selectedId && css.listRowBtnSelected,
                  tag.archived && css.listRowArchived,
                )}
              >
                <strong>{tag.name}</strong>
                {tag.aliases.length > 0 ? <span> ({tag.aliases.join(', ')})</span> : null}{' '}
                <span className={css.mutedSm}>
                  [{tag.mediaCount}] · r{tag.revision}
                </span>
                {((tag.parentIds?.length ?? 0) > 0 || (tag.childIds?.length ?? 0) > 0) ? (
                  <span data-testid={`tagmgmt-rel-badge-${tag.id}`} className={css.subCountBadge}>
                    {[
                      (tag.parentIds?.length ?? 0) > 0 ? `↑${tag.parentIds?.length}` : '',
                      (tag.childIds?.length ?? 0) > 0 ? `↓${tag.childIds?.length}` : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  </span>
                ) : null}
                {tag.archived ? (
                  <span data-testid={`tagmgmt-archived-badge-${tag.id}`} className={css.mutedSm}>
                    {' '}{t('tagMgmtArchivedBadge')}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}

      {selected ? (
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
              <button
                type="button"
                data-testid="tagmgmt-restore-btn"
                disabled={busy}
                onClick={() => void handleRestore()}
                className={css.btn}
              >
                {t('tagMgmtRestoreBtn')}
              </button>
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
            ) : (
              <button
                type="button"
                data-testid="tagmgmt-archive-btn"
                disabled={busy}
                onClick={() => setConfirmingArchive(true)}
                className={cx(css.btn, css.btnDanger)}
              >
                {t('tagMgmtArchiveBtn')}
              </button>
            )}
          </div>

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
                      onClick={() => handleJumpToTag(parent)}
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
                    onClick={() => handleJumpToTag(child)}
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
      ) : tags.length > 0 ? (
        <div className={css.muted}>{t('tagMgmtNoSelection')}</div>
      ) : null}
    </section>
  );
}
