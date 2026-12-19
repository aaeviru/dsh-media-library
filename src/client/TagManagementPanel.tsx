import { type MouseEvent as ReactMouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  BulkTagKindBackfillPreviewSuccess,
  BulkTagKindBackfillSource,
  BulkTagKindBackfillTargetKind,
  MergePreviewSuccess,
  MutationError,
  MutationErrorCode,
  TagKind,
  TagRelationRef,
  TagSummary,
  TopTagGroup,
} from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { TagBlacklistManager } from './ui/TagBlacklistManager.tsx';
import { TagPicker } from './ui/TagPicker.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import {
  formatTagKindLabel,
  getTagBadgeMeta,
  getTopGroupBadgeClass,
  getTopGroupDotClass,
  getTopGroupLabel,
} from './ui/tag-visuals.ts';

type Translate = (key: MediaLibraryKey) => string;

const EDITABLE_TAG_KINDS: readonly TagKind[] = ['custom', 'performer', 'seller', 'studio', 'series'];
const BULK_BACKFILL_TARGET_KINDS: readonly BulkTagKindBackfillTargetKind[] = ['performer', 'seller', 'studio'];

interface TagRowContextMenu {
  readonly tag: TagSummary;
  readonly x: number;
  readonly y: number;
}

export interface TagManagementFocusRequest {
  readonly tagId: number;
  readonly seq: number;
}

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
  focusRequest,
  refreshToken = 0,
  blacklistRefreshToken = 0,
  degraded = false,
  onBlacklistChanged,
}: {
  t: Translate;
  mediaLibrary: MediaLibraryNamespace;
  onChanged: () => Promise<void> | void;
  focusRequest?: TagManagementFocusRequest | null | undefined;
  refreshToken?: number | undefined;
  blacklistRefreshToken?: number | undefined;
  degraded?: boolean | undefined;
  onBlacklistChanged?: (() => void) | undefined;
}) {
  const [activeSubtab, setActiveSubtab] = useState<'tags' | 'blacklist'>('tags');
  const [blacklistCount, setBlacklistCount] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const [activeGroupKey, setActiveGroupKey] = useState<string>('all');
  const [showArchived, setShowArchived] = useState(false);
  const [tags, setTags] = useState<readonly TagSummary[]>([]);
  const [topGroups, setTopGroups] = useState<readonly TopTagGroup[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [detachedSelected, setDetachedSelected] = useState<TagSummary | null>(null);
  const [rowContextMenu, setRowContextMenu] = useState<TagRowContextMenu | null>(null);
  const rowContextMenuRef = useRef<HTMLDivElement>(null);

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
  const [confirmingArchiveBlacklistTagId, setConfirmingArchiveBlacklistTagId] = useState<number | null>(null);
  const [detachOnArchiveBlacklist, setDetachOnArchiveBlacklist] = useState(true);

  // M5-C (Issue 127): Previewable bulk tags.kind backfill state
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkSource, setBulkSource] = useState<BulkTagKindBackfillSource>('performer_aliases');
  const [bulkParentId, setBulkParentId] = useState<number | null>(null);
  const [bulkParentQuery, setBulkParentQuery] = useState('');
  const [bulkParentPool, setBulkParentPool] = useState<readonly TagSummary[] | null>(null);
  const [bulkTargetKind, setBulkTargetKind] = useState<BulkTagKindBackfillTargetKind>('performer');
  const [bulkIncludeNonCustom, setBulkIncludeNonCustom] = useState(false);
  const [bulkPreview, setBulkPreview] = useState<BulkTagKindBackfillPreviewSuccess | null>(null);
  const bulkPreviewSeqRef = useRef(0);

  const invalidateBulkPreview = useCallback(() => {
    bulkPreviewSeqRef.current += 1;
    setBulkPreview(null);
  }, []);

  useEffect(() => {
    if (typeof mediaLibrary.listTagBlacklist !== 'function') return;
    let active = true;
    void mediaLibrary
      .listTagBlacklist()
      .then((res) => {
        if (active && res.ok) {
          setBlacklistCount(res.value.length);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [mediaLibrary, blacklistRefreshToken]);

  const selectedInPage = tags.find((tag) => tag.id === selectedId) ?? null;
  const selected = selectedInPage ?? (detachedSelected?.id === selectedId ? detachedSelected : null);

  const reload = useCallback(async () => {
    try {
      const [res, groupsRes] = await Promise.all([
        mediaLibrary.listTags({
          query: query.trim() || undefined,
          topGroupKey: activeGroupKey === 'all' ? undefined : activeGroupKey,
          limit: 200,
          includeArchived: showArchived,
        }),
        typeof mediaLibrary.listTopTagGroups === 'function'
          ? mediaLibrary.listTopTagGroups().catch(() => null)
          : Promise.resolve(null),
      ]);
      if (groupsRes && groupsRes.ok) {
        setTopGroups(groupsRes.value);
        if (
          activeGroupKey.startsWith('cat:') &&
          !groupsRes.value.some((g) => g.groupKey === activeGroupKey)
        ) {
          setActiveGroupKey('all');
        }
      }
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
  }, [mediaLibrary, query, activeGroupKey, showArchived, selectedId, t]);

  const prevRefreshTokenRef = useRef(refreshToken);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    if (prevRefreshTokenRef.current === refreshToken) return;
    prevRefreshTokenRef.current = refreshToken;
    invalidateBulkPreview();
    void reload();
  }, [refreshToken, reload, invalidateBulkPreview]);

  useEffect(() => {
    if (!focusRequest) return;
    if (selectedId === focusRequest.tagId) {
      void reload();
    } else {
      setSelectedId(focusRequest.tagId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest]);

  useLayoutEffect(() => {
    const menu = rowContextMenuRef.current;
    if (!rowContextMenu || !menu) return;
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(rowContextMenu.x, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(rowContextMenu.y, window.innerHeight - rect.height - 8));
    if (x !== rowContextMenu.x || y !== rowContextMenu.y) {
      setRowContextMenu({ ...rowContextMenu, x, y });
    }
  }, [rowContextMenu]);

  useEffect(() => {
    if (!rowContextMenu) return;
    const dismissOnPointerDown = (ev: PointerEvent) => {
      if (rowContextMenuRef.current?.contains(ev.target as Node | null)) return;
      setRowContextMenu(null);
    };
    const dismiss = () => setRowContextMenu(null);
    const onKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') setRowContextMenu(null);
    };
    window.addEventListener('pointerdown', dismissOnPointerDown, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', dismissOnPointerDown, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [rowContextMenu]);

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
    setConfirmingArchiveBlacklistTagId((cur) => (cur === selectedId ? cur : null));
    setDetachOnArchiveBlacklist(true);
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

  useEffect(() => {
    if (!bulkOpen || bulkSource !== 'parent_descendants') {
      setBulkParentPool(null);
      return;
    }
    let cancelled = false;
    const trimmed = bulkParentQuery.trim();
    const effectiveQuery =
      bulkParentId !== null &&
      (bulkParentPool ?? []).some((tag) => tag.id === bulkParentId && tag.name.toLowerCase() === trimmed.toLowerCase())
        ? undefined
        : trimmed || undefined;
    void mediaLibrary
      .listTags({ query: effectiveQuery, limit: 50, includeArchived: false })
      .then((res) => {
        if (!cancelled && res.ok) {
          setBulkParentPool(res.value.tags);
        }
      })
      .catch(() => {
        // Non-fatal bulk backfill parent picker autocomplete error
      });
    return () => {
      cancelled = true;
    };
  }, [mediaLibrary, bulkOpen, bulkSource, bulkParentQuery, bulkParentId, refreshToken, tags]);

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
          invalidateBulkPreview();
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
    [onChanged, reload, t, invalidateBulkPreview],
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

  const handleUpdateKind = (nextKind: TagKind) => {
    if (!selected || (selected.kind ?? 'custom') === nextKind) return;
    return run(
      () =>
        mediaLibrary.updateTagKind({
          tagId: selected.id,
          kind: nextKind,
          expectedRevision: selected.revision,
        }),
      t('tagMgmtSaved'),
    );
  };

  const handleToggleTopGroup = (tag: TagSummary, nextPinned: boolean) => {
    setRowContextMenu(null);
    return run(
      () =>
        mediaLibrary.setTagTopGroup({
          tagId: tag.id,
          pinned: nextPinned,
          expectedRevision: tag.revision,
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
    return run(() => mediaLibrary.reorderTopTagGroups({ groupKeys: keys }), t('tagMgmtSaved'));
  };

  const handleRowContextMenu = (ev: ReactMouseEvent<HTMLButtonElement>, tag: TagSummary) => {
    ev.preventDefault();
    setRowContextMenu({ tag, x: ev.clientX, y: ev.clientY });
  };

  const handleArchive = () => {
    if (!selected) return;
    setConfirmingArchive(false);
    setConfirmingArchiveBlacklistTagId((cur) => (cur === selectedId ? cur : null));
    setDetachOnArchiveBlacklist(true);
    return run(
      () => mediaLibrary.archiveTag({ tagId: selected.id, expectedRevision: selected.revision }),
      t('tagMgmtSaved'),
    );
  };

  const handleArchiveAndBlacklist = async () => {
    if (!selected || typeof mediaLibrary.archiveAndBlacklistTag !== 'function') return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await mediaLibrary.archiveAndBlacklistTag({
        tagId: selected.id,
        expectedRevision: selected.revision,
        detachFromMedia: selected.mediaCount > 0 ? detachOnArchiveBlacklist : false,
      });
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
      } else if (res.value.ok) {
        setConfirmingArchiveBlacklistTagId(null);
        setBlacklistCount(res.value.entries.length);
        onBlacklistChanged?.();
        setMessage(`${t('tagMgmtArchiveBlacklistDone')}: ${selected.name}`);
        await reload();
        await Promise.resolve(onChanged());
      } else {
        setError(describeMutationError(t, res.value));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBlacklistArchivedTag = async () => {
    if (!selected || typeof mediaLibrary.addTagBlacklistEntries !== 'function') return;
    setBusy(true);
    setMessage(null);
    setError(null);
    try {
      const res = await mediaLibrary.addTagBlacklistEntries({ names: [selected.name] });
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
      } else if (res.value.ok) {
        setBlacklistCount(res.value.entries.length);
        onBlacklistChanged?.();
        setMessage(`${t('blacklistAddedPrefix')}: ${res.value.addedCount}`);
      } else {
        setError(res.value.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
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

  const handleBulkBackfillPreview = async () => {
    if (bulkSource === 'parent_descendants' && bulkParentId === null) return;
    const reqSeq = ++bulkPreviewSeqRef.current;
    setBusy(true);
    setMessage(null);
    setError(null);
    setBulkPreview(null);
    try {
      const res = await mediaLibrary.previewBulkTagKindBackfill({
        source: bulkSource,
        parentTagId: bulkSource === 'parent_descendants' ? (bulkParentId ?? undefined) : undefined,
        targetKind: bulkSource === 'performer_aliases' ? 'performer' : bulkTargetKind,
        includeNonCustom: bulkIncludeNonCustom,
      });
      if (reqSeq !== bulkPreviewSeqRef.current) return;
      if (!res.ok) setError(res.error.message || t('rpcError'));
      else if (res.value.ok) setBulkPreview(res.value);
      else setError(describeMutationError(t, res.value));
    } catch (err) {
      if (reqSeq !== bulkPreviewSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleBulkBackfillConfirm = async () => {
    if (!bulkPreview || bulkPreview.changes.length === 0) return;
    setBusy(true);
    setMessage(null);
    setError(null);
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
        setError(res.error.message || t('rpcError'));
      } else if (!res.value.ok) {
        setError(describeMutationError(t, res.value));
        if (
          res.value.code === 'REVISION_CONFLICT' ||
          res.value.code === 'TAG_ARCHIVED' ||
          res.value.code === 'TAG_NOT_FOUND'
        ) {
          invalidateBulkPreview();
          await reload();
        }
      } else {
        const applied = res.value;
        invalidateBulkPreview();
        setMessage(
          applied.updatedCount > 0
            ? t('tagMgmtBulkDone')
                .replace('{count}', String(applied.updatedCount))
                .replace('{kind}', formatTagKindLabel(applied.targetKind, t))
            : t('tagMgmtBulkNoopDone'),
        );
        await reload();
        await onChanged();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const bulkParentCandidates = useMemo(() => {
    const pool = bulkParentPool ?? (bulkParentQuery.trim() ? [] : tags);
    return pool.filter((tag) => !tag.archived);
  }, [bulkParentPool, bulkParentQuery, tags]);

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
      <div className={css.rowBetween}>
        <div className={css.rowTight}>
          <h3 className={css.sectionTitle}>{t('tagMgmtHeading')}</h3>
          <div className={css.sortSegmented} role="tablist" aria-label={t('tagMgmtHeading')}>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubtab === 'tags'}
              data-testid="tagmgmt-subtab-tags"
              onClick={() => setActiveSubtab('tags')}
              className={cx(css.sortSegBtn, activeSubtab === 'tags' && css.sortSegBtnActive)}
            >
              {t('tagMgmtSubtabTags')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubtab === 'blacklist'}
              data-testid="tagmgmt-subtab-blacklist"
              onClick={() => setActiveSubtab('blacklist')}
              className={cx(css.sortSegBtn, activeSubtab === 'blacklist' && css.sortSegBtnActive)}
            >
              {t('tagMgmtSubtabBlacklist')}
              {blacklistCount !== null ? ` (${blacklistCount})` : ''}
            </button>
          </div>
        </div>
        {activeSubtab === 'tags' ? (
          <button
            type="button"
            data-testid="tagmgmt-bulk-backfill-toggle"
            aria-expanded={bulkOpen}
            disabled={busy}
            onClick={() => {
              setBulkOpen((prev) => !prev);
              invalidateBulkPreview();
            }}
            className={cx(css.btn, css.btnSm, bulkOpen && css.btnPrimary)}
          >
            {t('tagMgmtBulkBackfillToggle')}
          </button>
        ) : null}
      </div>

      {activeSubtab === 'blacklist' ? (
        <TagBlacklistManager
          t={t}
          mediaLibrary={mediaLibrary}
          degraded={degraded}
          refreshToken={blacklistRefreshToken}
          testIdPrefix="tagmgmt-blacklist"
          onChanged={(nextEntries) => {
            setBlacklistCount(nextEntries.length);
            onBlacklistChanged?.();
          }}
        />
      ) : (
      <>

      {bulkOpen ? (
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
      ) : null}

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

      <div className={css.row}>
        <div data-testid="tagmgmt-group-bar" className={css.sortSegmented}>
          <button
            type="button"
            data-testid="tagmgmt-group-all"
            onClick={() => setActiveGroupKey('all')}
            className={cx(css.sortSegBtn, activeGroupKey === 'all' && css.sortSegBtnActive)}
          >
            {t('tagGroupAll')}
          </button>
          {topGroups.map((group) => (
            <button
              key={group.groupKey}
              type="button"
              data-testid={`tagmgmt-group-${group.groupKey}`}
              onClick={() => setActiveGroupKey(group.groupKey)}
              className={cx(
                css.sortSegBtn,
                css.topGroupTab,
                activeGroupKey === group.groupKey && css.sortSegBtnActive,
              )}
            >
              <span className={cx(css.groupDot, getTopGroupDotClass(group))} />
              {getTopGroupLabel(group, t)}
            </button>
          ))}
          <button
            type="button"
            data-testid="tagmgmt-group-other"
            onClick={() => setActiveGroupKey('other')}
            className={cx(css.sortSegBtn, activeGroupKey === 'other' && css.sortSegBtnActive)}
          >
            {t('tagGroupGeneral')}
          </button>
        </div>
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
          {tags.map((tag) => {
            const pinnedGroup = topGroups.find((g) => g.type === 'category' && g.tagId === tag.id);
            const badge = pinnedGroup
              ? { label: t('tagMgmtPinnedBadge'), className: getTopGroupBadgeClass(pinnedGroup.colorSlot) }
              : getTagBadgeMeta(tag, t);
            return (
              <li key={tag.id}>
                <button
                  type="button"
                  data-testid={`tagmgmt-row-${tag.id}`}
                  aria-pressed={tag.id === selectedId}
                  onClick={() => setSelectedId(tag.id)}
                  onContextMenu={(ev) => handleRowContextMenu(ev, tag)}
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
                  </span>{' '}
                  {badge ? (
                    <span
                      data-testid={`tagmgmt-kind-badge-${tag.id}`}
                      className={cx(css.kindBadge, badge.className)}
                    >
                      {badge.label}
                    </span>
                  ) : null}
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
            );
          })}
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

          {!selected.archived &&
          selected.kind !== 'performer' &&
          selected.kind !== 'seller' &&
          selected.kind !== 'studio' ? (() => {
            const pinnedIdx = topGroups.findIndex((g) => g.type === 'category' && g.tagId === selected.id);
            const pinnedGroup = pinnedIdx >= 0 ? topGroups[pinnedIdx]! : null;
            return (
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
                    onClick={() => void handleToggleTopGroup(selected, !pinnedGroup)}
                    className={cx(css.btn, css.btnSm, pinnedGroup && css.btnPrimary)}
                  >
                    {pinnedGroup ? t('tagMgmtTopGroupPinnedBtn') : t('tagMgmtTopGroupPinBtn')}
                  </button>
                </div>
              </div>
            );
          })() : null}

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
      ) : tags.length > 0 ? (
        <div className={css.muted}>{t('tagMgmtNoSelection')}</div>
      ) : null}

      {rowContextMenu ? (() => {
        const ctxTag = rowContextMenu.tag;
        const isStructural =
          ctxTag.kind === 'performer' || ctxTag.kind === 'seller' || ctxTag.kind === 'studio';
        const isPinned = topGroups.some((g) => g.type === 'category' && g.tagId === ctxTag.id);
        return (
          <div
            ref={rowContextMenuRef}
            role="menu"
            data-testid="tagmgmt-tag-context-menu"
            style={{ left: rowContextMenu.x, top: rowContextMenu.y }}
            className={css.contextMenu}
          >
            <div className={css.contextMenuHead}>{ctxTag.name}</div>
            {ctxTag.archived ? (
              <button type="button" role="menuitem" disabled className={css.contextMenuItem}>
                {t('errTagArchived')}
              </button>
            ) : isStructural ? (
              <button type="button" role="menuitem" disabled className={css.contextMenuItem}>
                {t('tagCtxStructuralHint')}
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                data-testid="tagmgmt-ctx-toggle-topgroup"
                disabled={busy}
                onClick={() => void handleToggleTopGroup(ctxTag, !isPinned)}
                className={cx(css.contextMenuItem, isPinned && css.contextMenuItemDanger)}
              >
                {isPinned ? t('tagCtxUnpinTop') : t('tagCtxPinTop')}
              </button>
            )}
            {!ctxTag.archived && typeof mediaLibrary.archiveAndBlacklistTag === 'function' ? (
              <>
                <div className={css.contextMenuDivider} />
                <button
                  type="button"
                  role="menuitem"
                  data-testid="tagmgmt-ctx-archive-blacklist"
                  disabled={busy || degraded}
                  onClick={() => {
                    setRowContextMenu(null);
                    setSelectedId(ctxTag.id);
                    setConfirmingArchive(false);
                    setDetachOnArchiveBlacklist(true);
                    setConfirmingArchiveBlacklistTagId(ctxTag.id);
                  }}
                  className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
                >
                  {t('tagCtxArchiveBlacklist')}
                </button>
              </>
            ) : null}
          </div>
        );
      })() : null}
      </>
      )}
    </section>
  );
}
