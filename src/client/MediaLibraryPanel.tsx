import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type {
  AmbiguousAliasWarning,
  CatalogMatchMode,
  LibraryOverview,
  MediaActionErrorCode,
  MediaActionResult,
  MediaFileStatus,
  MediaSearchItem,
  MediaSortField,
  MediaSortOrder,
  OpsStatus,
  SpikeStatus,
  TagKind,
  TagSummary,
  TopTagGroup,
} from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { BatchTagBar } from './BatchTagBar.tsx';
import { DiagnosticsImportDrawer } from './DiagnosticsImportDrawer.tsx';
import { IngestionPanel } from './IngestionPanel.tsx';
import { MediaFileDialogs } from './MediaFileDialogs.tsx';
import {
  MetadataBackfillPanel,
  type MetadataBackfillFocusRequest,
} from './MetadataBackfillPanel.tsx';
import { OpsDrawer } from './OpsDrawer.tsx';
import {
  TagManagementPanel,
  type TagManagementFocusRequest,
} from './TagManagementPanel.tsx';
import { MediaSortControls } from './ui/MediaSortControls.tsx';
import {
  MediaSearchCoordinator,
  type SearchCoordinatorCallbacks,
  type SearchExecutionOptions,
} from './ui/search-coordinator.ts';
import { Button, Tag, cx, type TagTone } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import {
  buildTagVisualTooltip,
  getTagSemanticChipClass,
  getTopGroupDotClass,
  getTopGroupLabel,
} from './ui/tag-visuals.ts';

type Translate = (key: MediaLibraryKey) => string;

type ActiveTab = 'library' | 'ingestion' | 'backfill' | 'tags' | 'ops' | 'diagnostics';

let persistedActiveTab: ActiveTab = 'library';

interface ContextMenuState {
  readonly item: MediaSearchItem;
  readonly mediaId: string;
  readonly filename: string;
  readonly x: number;
  readonly y: number;
}

type TagContextMenuState =
  | {
      readonly kind: 'group';
      readonly group: TopTagGroup;
      readonly x: number;
      readonly y: number;
    }
  | {
      readonly kind: 'tag';
      readonly tagId: number;
      readonly tagName: string;
      readonly tagKind?: TagKind | undefined;
      readonly revision?: number | undefined;
      readonly x: number;
      readonly y: number;
    };

interface SelectedFilterTag {
  readonly id: number;
  readonly name: string;
  readonly activeDescendantCount?: number | undefined;
  readonly kind?: TagKind | undefined;
  readonly topGroupColorSlot?: number | null | undefined;
  readonly topGroupNames?: readonly string[] | undefined;
}

function mapErrorCodeToMediaStatus(code: MediaActionErrorCode): MediaFileStatus | null {
  switch (code) {
    case 'FILE_NOT_FOUND':
      return 'missing';
    case 'NAS_OFFLINE_OR_TIMEOUT':
      return 'offline';
    case 'UNMAPPED_ROOT':
    case 'DISABLED_ROOT':
    case 'INVALID_UNC_ROOT':
      return 'unmapped';
    case 'PERMISSION_DENIED':
      return 'permission_denied';
    default:
      return null;
  }
}

export function MediaLibraryPanel({
  t,
  mediaLibrary,
}: {
  t: Translate;
  mediaLibrary: MediaLibraryNamespace;
}) {
  const [status, setStatus] = useState<SpikeStatus | null>(null);
  const [overview, setOverview] = useState<LibraryOverview | null>(null);
  const [opsStatus, setOpsStatus] = useState<OpsStatus | null>(null);
  const [activeTab, setActiveTabState] = useState<ActiveTab>(() => persistedActiveTab);
  const [mountedTabs, setMountedTabs] = useState<ReadonlySet<ActiveTab>>(
    () => new Set<ActiveTab>(['library', persistedActiveTab]),
  );
  const [selectedMediaIds, setSelectedMediaIds] = useState<ReadonlySet<string>>(new Set());

  const selectTab = useCallback((next: ActiveTab) => {
    persistedActiveTab = next;
    setActiveTabState(next);
    setMountedTabs((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
  }, []);

  const toggleTab = useCallback((target: Exclude<ActiveTab, 'library'>) => {
    setActiveTabState((prev) => {
      const next: ActiveTab = prev === target ? 'library' : target;
      persistedActiveTab = next;
      setMountedTabs((mounted) => (mounted.has(next) ? mounted : new Set([...mounted, next])));
      return next;
    });
  }, []);

  // Search filter state
  const [keyword, setKeyword] = useState('');
  const [catalogNumber, setCatalogNumber] = useState('');
  const [catalogMatchMode, setCatalogMatchMode] = useState<CatalogMatchMode>('exact');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [tagSearchInput, setTagSearchInput] = useState('');
  const [topGroups, setTopGroups] = useState<readonly TopTagGroup[]>([]);
  const [activeTopGroupKey, setActiveTopGroupKey] = useState<string>('all');
  const [draggingGroupKey, setDraggingGroupKey] = useState<string | null>(null);
  const [dragOverGroupKey, setDragOverGroupKey] = useState<string | null>(null);
  const [availableTags, setAvailableTags] = useState<readonly TagSummary[]>([]);
  const [tagAmbiguousAliases, setTagAmbiguousAliases] = useState<readonly AmbiguousAliasWarning[]>([]);
  const [selectedTags, setSelectedTags] = useState<readonly SelectedFilterTag[]>([]);
  const [untaggedOnly, setUntaggedOnly] = useState(false);
  const [sortBy, setSortBy] = useState<MediaSortField>('media_date');
  const [sortOrder, setSortOrder] = useState<MediaSortOrder>('desc');

  // Search results & pagination state
  const [items, setItems] = useState<readonly MediaSearchItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalMatching, setTotalMatching] = useState(0);
  const [searchElapsedMs, setSearchElapsedMs] = useState(0);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const coordinatorRef = useRef<MediaSearchCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new MediaSearchCoordinator({
      keyword,
      catalogNumber,
      catalogMatchMode,
      dateFrom,
      dateTo,
      selectedTagIds: selectedTags.map((tag) => tag.id),
      untaggedOnly,
      sortBy,
      sortOrder,
      tagSearchInput,
    });
  }
  const coordinator = coordinatorRef.current;
  coordinator.syncDraft({
    keyword,
    catalogNumber,
    catalogMatchMode,
    dateFrom,
    dateTo,
    selectedTagIds: selectedTags.map((tag) => tag.id),
    untaggedOnly,
    sortBy,
    sortOrder,
    tagSearchInput,
  });

  // Metadata Backfill & Tag Management quick-jump focus requests
  const [backfillFocusRequest, setBackfillFocusRequest] =
    useState<MetadataBackfillFocusRequest | null>(null);
  const backfillFocusSeqRef = useRef(0);
  const [tagMgmtFocusRequest, setTagMgmtFocusRequest] =
    useState<TagManagementFocusRequest | null>(null);
  const tagMgmtFocusSeqRef = useRef(0);
  const [tagMgmtRefreshToken, setTagMgmtRefreshToken] = useState(0);
  const [tagCatalogRefreshToken, setTagCatalogRefreshToken] = useState(0);
  const [blacklistRefreshToken, setBlacklistRefreshToken] = useState(0);
  const handleBlacklistChanged = useCallback(() => {
    setBlacklistRefreshToken((n) => n + 1);
  }, []);
  const loadTagsSeqRef = useRef(0);

  // Action, Context Menu & File-Op Modal state
  const [pendingMediaId, setPendingMediaId] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<MediaActionResult | null>(null);
  const [mediaOpStatus, setMediaOpStatus] = useState<{ readonly ok: boolean; readonly message: string } | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const [tagContextMenu, setTagContextMenu] = useState<TagContextMenuState | null>(null);
  const tagContextMenuRef = useRef<HTMLDivElement>(null);
  const [moveTarget, setMoveTarget] = useState<MediaSearchItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MediaSearchItem | null>(null);
  const [fileOpBusy, setFileOpBusy] = useState(false);

  const loadTopGroups = useCallback(async () => {
    if (typeof mediaLibrary.listTopTagGroups !== 'function') return;
    try {
      const res = await mediaLibrary.listTopTagGroups();
      if (res.ok) {
        setTopGroups(res.value);
        setActiveTopGroupKey((prev) =>
          prev.startsWith('cat:') && !res.value.some((g) => g.groupKey === prev) ? 'all' : prev,
        );
      }
    } catch {
      // Non-fatal top groups load error
    }
  }, [mediaLibrary]);

  const loadTags = useCallback(
    async (queryText: string, groupKeyOverride?: string) => {
      const effectiveGroupKey = groupKeyOverride ?? activeTopGroupKey;
      const reqSeq = ++loadTagsSeqRef.current;
      try {
        const res = await mediaLibrary.listTags({
          query: queryText.trim() || undefined,
          topGroupKey: effectiveGroupKey === 'all' ? undefined : effectiveGroupKey,
          limit: 40,
        });
        if (reqSeq !== loadTagsSeqRef.current) return;
        if (res.ok) {
          setAvailableTags(res.value.tags);
          setTagAmbiguousAliases(res.value.ambiguousAliases);
        }
      } catch {
        // Non-fatal tag autocomplete error
      }
    },
    [mediaLibrary, activeTopGroupKey],
  );

  const createSearchCallbacks = useCallback(
    (): SearchCoordinatorCallbacks => ({
      searchMedia: (query) => mediaLibrary.searchMedia(query),
      onSearchingChange: setSearching,
      onLoadingMoreChange: setLoadingMore,
      onClearNextCursor: () => setNextCursor(null),
      onError: setLoadError,
      onResult: (val, isAppend) => {
        setItems((prev) => (isAppend ? [...prev, ...val.items] : val.items));
        setNextCursor(val.nextCursor);
        setTotalMatching(val.totalMatching);
        setSearchElapsedMs(val.elapsedMs);
      },
      fallbackRpcError: () => t('rpcError'),
    }),
    [mediaLibrary, t],
  );

  const executeSearch = useCallback(
    async (options?: SearchExecutionOptions) => {
      await coordinator.executeSearch(createSearchCallbacks(), options);
    },
    [coordinator, createSearchCallbacks],
  );

  const refreshAll = useCallback(async () => {
    await coordinator.refreshAll({
      loadMetadata: async () => {
        const [statusRes, overviewRes, opsRes] = await Promise.all([
          mediaLibrary.spikeStatus(),
          mediaLibrary.getLibraryOverview(),
          mediaLibrary.getOpsStatus(),
          loadTopGroups(),
        ]);

        if (statusRes.ok) {
          setStatus(statusRes.value);
        } else {
          setLoadError(statusRes.error.message || t('rpcError'));
        }
        if (opsRes.ok) {
          setOpsStatus(opsRes.value);
        }

        if (overviewRes.ok) {
          setOverview(overviewRes.value);
        }
      },
      loadTags,
      searchCallbacks: createSearchCallbacks(),
    });
  }, [coordinator, mediaLibrary, t, loadTags, loadTopGroups, createSearchCallbacks]);

  useEffect(() => {
    void refreshAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void loadTags(tagSearchInput);
  }, [tagSearchInput, loadTags]);

  // Selection only ever refers to rows currently displayed.
  useEffect(() => {
    setSelectedMediaIds((prev) => {
      if (prev.size === 0) return prev;
      const visible = new Set(items.map((item) => item.mediaId));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  const toggleMediaSelected = useCallback((mediaId: string) => {
    setSelectedMediaIds((prev) => {
      const next = new Set(prev);
      if (next.has(mediaId)) next.delete(mediaId);
      else next.add(mediaId);
      return next;
    });
  }, []);

  const handleTagsChanged = useCallback(async () => {
    setTagCatalogRefreshToken((n) => n + 1);
    const draft = coordinator.getDraft();
    const tasks: Promise<unknown>[] = [loadTopGroups(), loadTags(draft.tagSearchInput), executeSearch()];
    if (draft.selectedTagIds.length > 0) {
      tasks.push(
        mediaLibrary
          .listTags({
            tagIds: draft.selectedTagIds,
            limit: draft.selectedTagIds.length,
            includeArchived: true,
          })
          .then((res) => {
            if (!res.ok) return;
            const byId = new Map(res.value.tags.map((tag) => [tag.id, tag]));
            setSelectedTags((prev) =>
              prev.map((item) => {
                const fresh = byId.get(item.id);
                return fresh
                  ? {
                      id: fresh.id,
                      name: fresh.name,
                      activeDescendantCount: fresh.activeDescendantCount,
                      kind: fresh.kind,
                      topGroupColorSlot: fresh.topGroupColorSlot,
                      topGroupNames: fresh.topGroupNames,
                    }
                  : item;
              }),
            );
          })
          .catch(() => {
            // Non-fatal selected chip metadata refresh error
          }),
      );
    }
    await Promise.all(tasks);
  }, [coordinator, loadTopGroups, loadTags, executeSearch, mediaLibrary]);

  const handleExternalTagsChanged = useCallback(async () => {
    setTagMgmtRefreshToken((n) => n + 1);
    await handleTagsChanged();
  }, [handleTagsChanged]);

  const handleBackfillApplied = useCallback(() => {
    void Promise.all([
      handleExternalTagsChanged(),
      mediaLibrary.getLibraryOverview().then((ov) => {
        if (ov.ok) setOverview(ov.value);
      }),
    ]);
  }, [handleExternalTagsChanged, mediaLibrary]);

  const openBackfillForMedia = useCallback(
    (mediaId: string) => {
      setContextMenu(null);
      backfillFocusSeqRef.current += 1;
      setBackfillFocusRequest({ mediaId, seq: backfillFocusSeqRef.current });
      selectTab('backfill');
    },
    [selectTab],
  );

  const openTagInManagement = useCallback(
    (tagId: number) => {
      setTagContextMenu(null);
      tagMgmtFocusSeqRef.current += 1;
      setTagMgmtFocusRequest({ tagId, seq: tagMgmtFocusSeqRef.current });
      selectTab('tags');
    },
    [selectTab],
  );

  useLayoutEffect(() => {
    const menu = tagContextMenuRef.current;
    if (!tagContextMenu || !menu) return;
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(tagContextMenu.x, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(tagContextMenu.y, window.innerHeight - rect.height - 8));
    if (x !== tagContextMenu.x || y !== tagContextMenu.y) {
      setTagContextMenu({ ...tagContextMenu, x, y });
    }
  }, [tagContextMenu]);

  // Dismiss tag/group context menu via capture pointerdown (never blocked by stopPropagation), Escape, or blur
  useEffect(() => {
    if (!tagContextMenu) return;
    const handlePointerDown = (ev: PointerEvent) => {
      if (tagContextMenuRef.current?.contains(ev.target as Node | null)) return;
      setTagContextMenu(null);
    };
    const dismiss = () => setTagContextMenu(null);
    const handleKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') setTagContextMenu(null);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('blur', dismiss);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('blur', dismiss);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [tagContextMenu]);

  useLayoutEffect(() => {
    const menu = contextMenuRef.current;
    if (!contextMenu || !menu) return;
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(contextMenu.x, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(contextMenu.y, window.innerHeight - rect.height - 8));
    if (x !== contextMenu.x || y !== contextMenu.y) {
      setContextMenu({ ...contextMenu, x, y });
    }
  }, [contextMenu]);

  // Dismiss context menu on window click, viewport changes or Escape key
  useEffect(() => {
    if (!contextMenu) return;
    const handleGlobalClick = () => setContextMenu(null);
    const handleGlobalKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setContextMenu(null);
      }
    };
    window.addEventListener('click', handleGlobalClick);
    window.addEventListener('resize', handleGlobalClick);
    window.addEventListener('scroll', handleGlobalClick, true);
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => {
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('resize', handleGlobalClick);
      window.removeEventListener('scroll', handleGlobalClick, true);
      window.removeEventListener('keydown', handleGlobalKeyDown);
    };
  }, [contextMenu]);

  const handleAction = useCallback(
    async (action: 'open' | 'reveal', mediaId: string) => {
      setContextMenu(null);
      setPendingMediaId(`${action}:${mediaId}`);
      try {
        const res =
          action === 'open'
            ? await mediaLibrary.openMedia(mediaId)
            : await mediaLibrary.revealMedia(mediaId);
        if (res.ok) {
          const actionResult = res.value;
          setLastResult(actionResult);
          if (actionResult.ok) {
            setItems((prev) =>
              prev.map((it) => (it.mediaId === mediaId ? { ...it, status: 'indexed' } : it)),
            );
          } else {
            const mappedStatus = mapErrorCodeToMediaStatus(actionResult.code);
            if (mappedStatus) {
              setItems((prev) =>
                prev.map((it) => (it.mediaId === mediaId ? { ...it, status: mappedStatus } : it)),
              );
            }
          }
        } else {
          setLastResult({
            ok: false,
            mediaId,
            action,
            code: 'OPENER_FAILED',
            message: res.error.message || t('rpcError'),
            elapsedMs: 0,
          });
        }
      } catch (err) {
        setLastResult({
          ok: false,
          mediaId,
          action,
          code: 'OPENER_FAILED',
          message: err instanceof Error ? err.message : String(err),
          elapsedMs: 0,
        });
      } finally {
        setPendingMediaId(null);
      }
    },
    [mediaLibrary, t],
  );

  const toggleTagSelection = useCallback(
    (tag: SelectedFilterTag) => {
      setSelectedTags((prev) => {
        const exists = prev.some((item) => item.id === tag.id);
        const next = exists ? prev.filter((item) => item.id !== tag.id) : [...prev, tag];
        const nextIds = next.map((item) => item.id);
        coordinator.patchDraft({ selectedTagIds: nextIds });
        void executeSearch({ overrideTagIds: nextIds });
        return next;
      });
    },
    [coordinator, executeSearch],
  );

  const handleSortFieldChange = useCallback(
    (nextSortBy: MediaSortField) => {
      const current = coordinator.getDraft();
      if (nextSortBy === current.sortBy) return;
      coordinator.patchDraft({ sortBy: nextSortBy });
      setSortBy(nextSortBy);
      void executeSearch({
        preserveAppliedFilters: true,
        overrideSortBy: nextSortBy,
        overrideSortOrder: current.sortOrder,
      });
    },
    [coordinator, executeSearch],
  );

  const handleSortOrderToggle = useCallback(() => {
    const current = coordinator.getDraft();
    const nextSortOrder: MediaSortOrder = current.sortOrder === 'desc' ? 'asc' : 'desc';
    coordinator.patchDraft({ sortOrder: nextSortOrder });
    setSortOrder(nextSortOrder);
    void executeSearch({
      preserveAppliedFilters: true,
      overrideSortBy: current.sortBy,
      overrideSortOrder: nextSortOrder,
    });
  }, [coordinator, executeSearch]);

  const handleToggleUntaggedOnly = useCallback(() => {
    const next = !untaggedOnly;
    setUntaggedOnly(next);
    coordinator.patchDraft({ untaggedOnly: next });
    void executeSearch({ overrideUntaggedOnly: next });
  }, [untaggedOnly, coordinator, executeSearch]);

  const handleResetFilters = useCallback(() => {
    setKeyword('');
    setCatalogNumber('');
    setCatalogMatchMode('exact');
    setDateFrom('');
    setDateTo('');
    setSelectedTags([]);
    setActiveTopGroupKey('all');
    setUntaggedOnly(false);
    setSortBy('media_date');
    setSortOrder('desc');
    coordinator.patchDraft({
      keyword: '',
      catalogNumber: '',
      catalogMatchMode: 'exact',
      dateFrom: '',
      dateTo: '',
      selectedTagIds: [],
      untaggedOnly: false,
      sortBy: 'media_date',
      sortOrder: 'desc',
    });
    void executeSearch({
      overrideTagIds: [],
      overrideUntaggedOnly: false,
      overrideKeyword: '',
      overrideCatalog: '',
      overrideCatalogMode: 'exact',
      overrideDateFrom: '',
      overrideDateTo: '',
      overrideSortBy: 'media_date',
      overrideSortOrder: 'desc',
    });
  }, [coordinator, executeSearch]);

  const handleReorderTopGroups = useCallback(
    async (sourceKey: string, targetKey: string) => {
      if (!sourceKey || !targetKey || sourceKey === targetKey) return;
      const keys = topGroups.map((g) => g.groupKey);
      const fromIdx = keys.indexOf(sourceKey);
      const toIdx = keys.indexOf(targetKey);
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = keys.splice(fromIdx, 1);
      keys.splice(toIdx, 0, moved!);
      try {
        const res = await mediaLibrary.reorderTopTagGroups({ groupKeys: keys });
        if (res.ok && res.value.ok) {
          setTopGroups(res.value.groups);
          await handleExternalTagsChanged();
        } else if (res.ok && !res.value.ok) {
          setLoadError(res.value.message);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [topGroups, mediaLibrary, handleExternalTagsChanged],
  );

  const handleMoveTopGroupStep = useCallback(
    async (groupKey: string, delta: -1 | 1) => {
      setTagContextMenu(null);
      const idx = topGroups.findIndex((g) => g.groupKey === groupKey);
      const target = topGroups[idx + delta];
      if (!target) return;
      await handleReorderTopGroups(groupKey, target.groupKey);
    },
    [topGroups, handleReorderTopGroups],
  );

  const handleSetTagTopGroupFromLibrary = useCallback(
    async (tagId: number, pinned: boolean, knownRevision?: number) => {
      setTagContextMenu(null);
      try {
        let revision = knownRevision;
        if (revision === undefined) {
          const singleRes = await mediaLibrary.listTags({
            tagIds: [tagId],
            limit: 1,
            includeArchived: true,
          });
          if (!singleRes.ok || !singleRes.value.tags[0]) return;
          revision = singleRes.value.tags[0].revision;
        }
        const res = await mediaLibrary.setTagTopGroup({
          tagId,
          pinned,
          expectedRevision: revision,
        });
        if (res.ok && res.value.ok) {
          await handleExternalTagsChanged();
        } else if (res.ok && !res.value.ok) {
          setLoadError(res.value.message);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    },
    [mediaLibrary, handleExternalTagsChanged],
  );

  const handleRowContextMenu = useCallback(
    (ev: ReactMouseEvent<HTMLTableRowElement>, item: MediaSearchItem) => {
      ev.preventDefault();
      setContextMenu({
        item,
        mediaId: item.mediaId,
        filename: item.filename,
        x: ev.clientX,
        y: ev.clientY,
      });
    },
    [],
  );

  const isDegraded = Boolean(opsStatus?.degradedState.degraded);

  const openMoveDialog = useCallback((item: MediaSearchItem) => {
    setContextMenu(null);
    setDeleteTarget(null);
    setMoveTarget(item);
  }, []);

  const closeMoveDialog = useCallback(() => {
    setMoveTarget(null);
  }, []);

  const openDeleteDialog = useCallback((item: MediaSearchItem) => {
    setContextMenu(null);
    setMoveTarget(null);
    setDeleteTarget(item);
  }, []);

  const closeDeleteDialog = useCallback(() => {
    setDeleteTarget(null);
  }, []);

  const handleFileOpRevisionConflict = useCallback(() => {
    void executeSearch({ preserveAppliedFilters: true });
  }, [executeSearch]);

  const handleMoveSuccess = useCallback(
    async (relativePath: string) => {
      setMoveTarget(null);
      setMediaOpStatus({
        ok: true,
        message: `${t('moveMediaSuccessPrefix')} ${relativePath}`,
      });
      await Promise.all([
        executeSearch({ preserveAppliedFilters: true }),
        mediaLibrary.getLibraryOverview().then((ov) => {
          if (ov.ok) setOverview(ov.value);
        }),
      ]);
    },
    [executeSearch, mediaLibrary, t],
  );

  const handleDeleteSuccess = useCallback(
    async (deletedId: string, trashRelativePath: string | null, purgedMissing?: boolean) => {
      setDeleteTarget(null);
      setSelectedMediaIds((prev) => {
        if (!prev.has(deletedId)) return prev;
        const next = new Set(prev);
        next.delete(deletedId);
        return next;
      });
      setMediaOpStatus({
        ok: true,
        message: purgedMissing
          ? t('deleteMediaPurgedSuccess')
          : `${t('deleteMediaSuccessPrefix')} ${trashRelativePath ?? '.trash'}`,
      });
      await Promise.all([
        executeSearch({ preserveAppliedFilters: true }),
        mediaLibrary.getLibraryOverview().then((ov) => {
          if (ov.ok) setOverview(ov.value);
        }),
        loadTags(coordinator.getDraft().tagSearchInput),
      ]);
    },
    [coordinator, executeSearch, loadTags, mediaLibrary, t],
  );

  const handleProbeRecovered = useCallback((mediaId: string) => {
    setItems((prev) =>
      prev.map((it) => (it.mediaId === mediaId ? { ...it, status: 'indexed' } : it)),
    );
    setDeleteTarget((prev) =>
      prev && prev.mediaId === mediaId ? { ...prev, status: 'indexed' } : prev,
    );
  }, []);

  const handleRowKeyDown = useCallback(
    (ev: ReactKeyboardEvent<HTMLTableRowElement>, item: MediaSearchItem) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void handleAction('open', item.mediaId);
      } else if (ev.key === 'r' || ev.key === 'R') {
        ev.preventDefault();
        void handleAction('reveal', item.mediaId);
      } else if (ev.key === 'Escape') {
        setContextMenu(null);
      }
    },
    [handleAction],
  );

  const renderStatusBadge = (st: MediaFileStatus) => {
    let label = t('statusIndexed');
    let tone: TagTone = 'success';
    if (st === 'missing') {
      label = t('statusMissing');
      tone = 'danger';
    } else if (st === 'offline') {
      label = t('statusOffline');
      tone = 'warning';
    } else if (st === 'unmapped') {
      label = t('statusUnmapped');
      tone = 'warning';
    } else if (st === 'permission_denied') {
      label = t('statusPermission');
      tone = 'danger';
    }
    return (
      <span data-testid={`media-status-${st}`}>
        <Tag tone={tone}>{label}</Tag>
      </span>
    );
  };

  // Show Diagnostics/Import inline on Library view only when the library is empty (onboarding),
  // or when the Diagnostics tab is active.
  const showDiagnosticsVisible =
    activeTab === 'diagnostics' || (activeTab === 'library' && overview?.counts.mediaFiles === 0);

  useEffect(() => {
    if (!showDiagnosticsVisible) return;
    setMountedTabs((prev) => {
      if (prev.has('diagnostics')) return prev;
      const next = new Set(prev);
      next.add('diagnostics');
      return next;
    });
  }, [showDiagnosticsVisible]);

  return (
    <div className={css.root}>
      {/* Top Header & Mutually Exclusive State-Preserving Tab Navigation (Issue #42 B5) */}
      <div className={css.header}>
        <div>
          <h2 className={css.heading}>{t('heading')}</h2>
          <p className={css.subtitle}>{t('subtitle')}</p>
        </div>
        <div className={css.headerControls}>
          <div role="tablist" aria-label={t('heading')} className={css.tabBar}>
            <button
              type="button"
              role="tab"
              data-testid="tab-library-btn"
              aria-selected={activeTab === 'library'}
              onClick={() => selectTab('library')}
              className={cx(css.tabBtn, activeTab === 'library' && css.tabBtnActive)}
            >
              {t('tabLibrary')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-ingestion-panel-btn"
              aria-selected={activeTab === 'ingestion'}
              aria-pressed={activeTab === 'ingestion'}
              onClick={() => toggleTab('ingestion')}
              className={cx(css.tabBtn, activeTab === 'ingestion' && css.tabBtnActive)}
            >
              {t('toggleIngestionPanel')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-backfill-panel-btn"
              aria-selected={activeTab === 'backfill'}
              aria-pressed={activeTab === 'backfill'}
              onClick={() => toggleTab('backfill')}
              className={cx(css.tabBtn, activeTab === 'backfill' && css.tabBtnActive)}
            >
              {t('toggleBackfillPanel')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-tag-mgmt-btn"
              aria-selected={activeTab === 'tags'}
              aria-pressed={activeTab === 'tags'}
              onClick={() => toggleTab('tags')}
              className={cx(css.tabBtn, activeTab === 'tags' && css.tabBtnActive)}
            >
              {t('toggleTagMgmt')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-ops-panel-btn"
              aria-selected={activeTab === 'ops'}
              aria-pressed={activeTab === 'ops'}
              onClick={() => toggleTab('ops')}
              className={cx(css.tabBtn, activeTab === 'ops' && css.tabBtnActive)}
            >
              {t('toggleOpsPanel')}
            </button>
            <button
              type="button"
              role="tab"
              data-testid="toggle-diagnostics-btn"
              aria-selected={activeTab === 'diagnostics'}
              aria-pressed={activeTab === 'diagnostics'}
              onClick={() => toggleTab('diagnostics')}
              className={cx(css.tabBtn, activeTab === 'diagnostics' && css.tabBtnActive)}
            >
              {t('toggleDiagnostics')}
            </button>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshAll()}
            disabled={searching}
          >
            {t('refresh')}
          </Button>
        </div>
      </div>

      {/* Read-Only Degraded Mode Alert Banner (Issue #6 B4) */}
      {opsStatus?.degradedState.degraded ? (
        <div role="alert" data-testid="degraded-mode-banner" className={cx(css.banner, css.bannerDanger)}>
          <strong>{t('opsDegradedBanner')}</strong>{' '}
          {opsStatus.degradedState.reason ? <span>({opsStatus.degradedState.reason})</span> : null}
        </div>
      ) : null}

      {/* Overview Summary Strip */}
      {overview ? (
        <div className={css.overviewStrip}>
          <div>
            <strong>{t('indexedSummary')}:</strong>{' '}
            <code data-testid="overview-counts">
              {overview.counts.mediaFiles} files · {overview.counts.tags} tags ·{' '}
              {overview.counts.tagAliases} aliases
            </code>
          </div>
          <div>
            <strong>{t('activeUncRoot')}:</strong> <code>{overview.activeUncRoot}</code>
          </div>
          <div>
            <strong>{t('localDbPath')}:</strong> <code>{overview.databasePath}</code>
          </div>
        </div>
      ) : null}

      {/* Error Banner */}
      {loadError ? (
        <div role="alert" data-testid="media-library-error-banner" className={cx(css.banner, css.bannerDanger)}>
          {loadError}
        </div>
      ) : null}

      {mediaOpStatus ? (
        <div
          role="status"
          data-testid="media-op-status-banner"
          className={cx(css.banner, mediaOpStatus.ok ? css.bannerSuccess : css.bannerDanger)}
        >
          {mediaOpStatus.message}
        </div>
      ) : null}

      {/* Last Native Opener Action Banner */}
      {lastResult ? (
        <section
          data-testid="last-action-banner"
          className={cx(css.banner, css.stackSm, lastResult.ok ? css.bannerSuccess : css.bannerDanger)}
        >
          <div>
            <strong>{t('lastActionHeading')}:</strong>{' '}
            <code>
              [{lastResult.ok ? 'OK' : lastResult.code}] {lastResult.action}({lastResult.mediaId})
            </code>{' '}
            <span>({lastResult.elapsedMs} ms)</span>
          </div>
          {lastResult.resolvedUncPath ? (
            <div>
              <strong>UNC:</strong> <code>{lastResult.resolvedUncPath}</code>
            </div>
          ) : null}
          {!lastResult.ok ? <div>{lastResult.message}</div> : null}
        </section>
      ) : null}

      {/* Import & M1 Diagnostics View (visible on Diagnostics tab, or inline on empty Library) */}
      {(mountedTabs.has('diagnostics') || showDiagnosticsVisible) ? (
        <DiagnosticsImportDrawer
          t={t}
          mediaLibrary={mediaLibrary}
          hidden={!showDiagnosticsVisible}
          status={status}
          defaultSourcePath={overview?.defaultTagStudioSourcePath ?? ''}
          defaultUncRoot={overview?.activeUncRoot ?? ''}
          pendingMediaId={pendingMediaId}
          onAction={handleAction}
          onImportSuccess={refreshAll}
          onError={setLoadError}
        />
      ) : null}

      {/* Issue #6 Backup, Restore & Cold-Fallback Ops View (lazy-mounted, state-preserved) */}
      {mountedTabs.has('ops') && opsStatus ? (
        <OpsDrawer
          t={t}
          mediaLibrary={mediaLibrary}
          opsStatus={opsStatus}
          hidden={activeTab !== 'ops'}
          onOpsStatusChange={setOpsStatus}
        />
      ) : null}

      {/* Issue #7 Staging & Recoverable Ingestion View (lazy-mounted, state-preserved) */}
      {mountedTabs.has('ingestion') ? (
        <div hidden={activeTab !== 'ingestion'} className={activeTab !== 'ingestion' ? css.hiddenTab : undefined}>
          <IngestionPanel
            t={t}
            mediaLibrary={mediaLibrary}
            degraded={Boolean(opsStatus?.degradedState.degraded)}
            topGroups={topGroups}
            refreshToken={tagCatalogRefreshToken}
            onCommitted={handleExternalTagsChanged}
            onBlacklistChanged={handleBlacklistChanged}
          />
        </div>
      ) : null}

      {/* Issue #66 Metadata Backfill View (lazy-mounted, state-preserved) */}
      {mountedTabs.has('backfill') ? (
        <div hidden={activeTab !== 'backfill'} className={activeTab !== 'backfill' ? css.hiddenTab : undefined}>
          <MetadataBackfillPanel
            t={t}
            mediaLibrary={mediaLibrary}
            degraded={isDegraded}
            focusRequest={backfillFocusRequest}
            topGroups={topGroups}
            refreshToken={tagCatalogRefreshToken}
            onApplied={handleBackfillApplied}
            onBlacklistChanged={handleBlacklistChanged}
          />
        </div>
      ) : null}

      {/* Issue #5 Tag & Alias Management View (lazy-mounted, state-preserved) */}
      {mountedTabs.has('tags') ? (
        <div hidden={activeTab !== 'tags'} className={activeTab !== 'tags' ? css.hiddenTab : undefined}>
          <TagManagementPanel
            t={t}
            mediaLibrary={mediaLibrary}
            onChanged={handleTagsChanged}
            focusRequest={tagMgmtFocusRequest}
            refreshToken={tagMgmtRefreshToken}
            blacklistRefreshToken={blacklistRefreshToken}
            degraded={isDegraded}
            onBlacklistChanged={handleBlacklistChanged}
          />
        </div>
      ) : null}

      {/* Main Library View (Search & Filter + Batch Bar + Results Table; state preserved across tab switches) */}
      <div
        data-testid="library-main-view"
        hidden={activeTab !== 'library'}
        className={cx(css.stackMd, activeTab !== 'library' && css.hiddenTab)}
      >
        <section className={css.panel}>
          <div className={css.filterGrid}>
            {/* Keyword Search */}
            <div className={css.stackSm}>
              <label className={css.fieldLabel}>{t('searchKeywordLabel')}</label>
              <input
                type="text"
                data-testid="search-keyword-input"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void executeSearch();
                }}
                placeholder={t('searchKeywordPlaceholder')}
                className={css.control}
              />
            </div>

            {/* Catalog Number + Exact/Prefix Mode */}
            <div className={css.stackSm}>
              <div className={css.rowBetween}>
                <label className={css.fieldLabel}>{t('catalogLabel')}</label>
                <div className={css.rowTight}>
                  <button
                    type="button"
                    data-testid="catalog-mode-exact"
                    onClick={() => setCatalogMatchMode('exact')}
                    className={cx(css.btn, css.btnXs, catalogMatchMode === 'exact' && css.btnActive)}
                  >
                    {t('catalogExact')}
                  </button>
                  <button
                    type="button"
                    data-testid="catalog-mode-prefix"
                    onClick={() => setCatalogMatchMode('prefix')}
                    className={cx(css.btn, css.btnXs, catalogMatchMode === 'prefix' && css.btnActive)}
                  >
                    {t('catalogPrefix')}
                  </button>
                </div>
              </div>
              <input
                type="text"
                data-testid="search-catalog-input"
                value={catalogNumber}
                onChange={(e) => setCatalogNumber(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void executeSearch();
                }}
                placeholder={t('catalogPlaceholder')}
                className={css.control}
              />
            </div>

            {/* Date From */}
            <div className={css.stackSm}>
              <label className={css.fieldLabel}>{t('dateFromLabel')}</label>
              <input
                type="text"
                data-testid="search-date-from-input"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void executeSearch();
                }}
                placeholder="YYYY-MM-DD"
                className={css.control}
              />
            </div>

            {/* Date To */}
            <div className={css.stackSm}>
              <label className={css.fieldLabel}>{t('dateToLabel')}</label>
              <input
                type="text"
                data-testid="search-date-to-input"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void executeSearch();
                }}
                placeholder="YYYY-MM-DD"
                className={css.control}
              />
            </div>
          </div>

          {/* Tag & Alias Search + Multi-Tag AND Chips */}
          <div className={css.stack}>
            <div className={css.row}>
              <label className={css.fieldLabel}>{t('tagFilterLabel')}</label>
              <input
                type="text"
                data-testid="tag-search-input"
                value={tagSearchInput}
                onChange={(e) => setTagSearchInput(e.target.value)}
                placeholder={t('tagSearchPlaceholder')}
                className={cx(css.control, css.controlFlex)}
              />
              <button
                type="button"
                data-testid="untagged-only-toggle-btn"
                aria-pressed={untaggedOnly}
                onClick={handleToggleUntaggedOnly}
                className={cx(css.btn, untaggedOnly && css.btnActive)}
              >
                {t('untaggedOnlyToggle')}
              </button>
              <button
                type="button"
                data-testid="search-submit-btn"
                disabled={searching}
                onClick={() => void executeSearch()}
                className={cx(css.btn, css.btnPrimary)}
              >
                {searching ? t('searchingBtn') : t('searchBtn')}
              </button>
              <button
                type="button"
                data-testid="search-reset-btn"
                onClick={handleResetFilters}
                className={css.btn}
              >
                {t('clearFiltersBtn')}
              </button>
            </div>

            {/* Variant A+ Top-Level Tag Group Bar (fixed All -> draggable structural & pinned parent groups -> fixed General) */}
            {topGroups.length > 0 ? (
              <div className={css.rowBetween}>
                <div data-testid="tag-top-groups-bar" className={css.sortSegmented}>
                  <button
                    type="button"
                    data-testid="tag-group-tab-all"
                    onClick={() => setActiveTopGroupKey('all')}
                    className={cx(css.sortSegBtn, activeTopGroupKey === 'all' && css.sortSegBtnActive)}
                  >
                    {t('tagGroupAll')}
                  </button>
                  {topGroups.map((group) => {
                    const isActive = activeTopGroupKey === group.groupKey;
                    const isDragging = draggingGroupKey === group.groupKey;
                    const isDragOver = dragOverGroupKey === group.groupKey && draggingGroupKey !== group.groupKey;
                    return (
                      <button
                        key={group.groupKey}
                        type="button"
                        draggable={!isDegraded}
                        data-testid={`tag-group-tab-${group.groupKey}`}
                        onClick={() => setActiveTopGroupKey(group.groupKey)}
                        onContextMenu={(ev) => {
                          ev.preventDefault();
                          setContextMenu(null);
                          setTagContextMenu({ kind: 'group', group, x: ev.clientX, y: ev.clientY });
                        }}
                        onDragStart={(ev) => {
                          if (isDegraded) return;
                          setDraggingGroupKey(group.groupKey);
                          ev.dataTransfer.effectAllowed = 'move';
                          ev.dataTransfer.setData('text/plain', group.groupKey);
                        }}
                        onDragOver={(ev) => {
                          if (!draggingGroupKey || draggingGroupKey === group.groupKey) return;
                          ev.preventDefault();
                          setDragOverGroupKey(group.groupKey);
                        }}
                        onDragLeave={() => {
                          setDragOverGroupKey((prev) => (prev === group.groupKey ? null : prev));
                        }}
                        onDrop={(ev) => {
                          if (isDegraded) return;
                          ev.preventDefault();
                          const sourceKey = draggingGroupKey ?? ev.dataTransfer.getData('text/plain');
                          setDraggingGroupKey(null);
                          setDragOverGroupKey(null);
                          void handleReorderTopGroups(sourceKey, group.groupKey);
                        }}
                        onDragEnd={() => {
                          setDraggingGroupKey(null);
                          setDragOverGroupKey(null);
                        }}
                        className={cx(
                          css.sortSegBtn,
                          css.topGroupTab,
                          !isDegraded && css.topGroupTabDraggable,
                          isActive && css.sortSegBtnActive,
                          isDragging && css.topGroupTabDragging,
                          isDragOver && css.topGroupTabDragOver,
                        )}
                      >
                        {!isDegraded ? <span className={css.dragGrip}>⋮⋮</span> : null}
                        <span className={cx(css.groupDot, getTopGroupDotClass(group))} />
                        {getTopGroupLabel(group, t)} ({group.tagCount})
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    data-testid="tag-group-tab-other"
                    onClick={() => setActiveTopGroupKey('other')}
                    className={cx(css.sortSegBtn, activeTopGroupKey === 'other' && css.sortSegBtnActive)}
                  >
                    {t('tagGroupGeneral')}
                  </button>
                </div>
                <span className={css.mutedSm}>{t('tagTopGroupsHint')}</span>
              </div>
            ) : null}

            {/* Active Selected Tag AND Filter Chips */}
            {selectedTags.length > 0 ? (
              <div data-testid="active-tag-filters" className={css.rowTight}>
                <span className={css.muted}>{t('activeTagFilters')}</span>
                {selectedTags.map((tag) => {
                  const live = availableTags.find((item) => item.id === tag.id);
                  const descCount = live?.activeDescendantCount ?? tag.activeDescendantCount ?? 0;
                  const visualSource = live ?? tag;
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      data-testid={`active-tag-chip-${tag.id}`}
                      title={buildTagVisualTooltip(tag.name, visualSource, t)}
                      onClick={() => toggleTagSelection(tag)}
                      className={cx(
                        css.pillChip,
                        getTagSemanticChipClass(visualSource),
                        css.pillChipActive,
                      )}
                    >
                      {tag.name}
                      {descCount > 0 ? (
                        <span className={css.mutedSm}>
                          ({t('tagFilterIncludesDescendants').replace('{count}', String(descCount))})
                        </span>
                      ) : null}{' '}
                      ×
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* Available Tag Suggestions (Name + Aliases + Count) */}
            {availableTags.length > 0 ? (
              <div data-testid="tag-suggestions-list" className={css.suggestionsList}>
                {availableTags.slice(0, 24).map((tag) => {
                  const isSelected = selectedTags.some((item) => item.id === tag.id);
                  const isPinned = topGroups.some((g) => g.type === 'category' && g.tagId === tag.id);
                  const aliasLabel =
                    tag.aliases.length > 0 ? ` (${tag.aliases.slice(0, 2).join(', ')})` : '';
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      data-testid={`tag-option-${tag.id}`}
                      title={buildTagVisualTooltip(tag.name, tag, t)}
                      onClick={() =>
                        toggleTagSelection({
                          id: tag.id,
                          name: tag.name,
                          activeDescendantCount: tag.activeDescendantCount,
                          kind: tag.kind,
                          topGroupColorSlot: tag.topGroupColorSlot,
                          topGroupNames: tag.topGroupNames,
                        })
                      }
                      onContextMenu={(ev) => {
                        ev.preventDefault();
                        setContextMenu(null);
                        setTagContextMenu({
                          kind: 'tag',
                          tagId: tag.id,
                          tagName: tag.name,
                          tagKind: tag.kind,
                          revision: tag.revision,
                          x: ev.clientX,
                          y: ev.clientY,
                        });
                      }}
                      className={cx(
                        css.pillChip,
                        getTagSemanticChipClass(tag),
                        isSelected && css.pillChipActive,
                      )}
                    >
                      {isPinned ? <span className={css.mutedSm}>★</span> : null}
                      {tag.name}
                      {aliasLabel}
                      {(tag.activeDescendantCount ?? 0) > 0 ? (
                        <span
                          data-testid={`tag-descendant-badge-${tag.id}`}
                          className={css.subCountBadge}
                        >
                          {t('tagDescendantCountHint').replace(
                            '{count}',
                            String(tag.activeDescendantCount ?? 0),
                          )}
                        </span>
                      ) : null}{' '}
                      <span className={css.mutedSm}>[{tag.mediaCount}]</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* Ambiguous Alias Warning */}
            {tagAmbiguousAliases.length > 0 ? (
              <div data-testid="ambiguous-alias-warning" className={cx(css.banner, css.bannerWarn)}>
                {tagAmbiguousAliases.map((amb) => (
                  <div key={amb.normalizedAlias}>
                    Shared alias <code>{amb.normalizedAlias}</code> maps to multiple tags:{' '}
                    {amb.matchingTags.map((m) => `${m.name} (#${m.id})`).join(', ')}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </section>

        {/* Results Section */}
        <section className={css.stackMd}>
          <div className={css.rowBetween}>
            <h3 className={css.resultsTitle}>
              {t('resultsHeading')}{' '}
              <code data-testid="search-results-summary" className={css.muted}>
                ({items.length} / {totalMatching} · {searchElapsedMs} ms)
              </code>
            </h3>
            <MediaSortControls
              t={t}
              sortBy={sortBy}
              sortOrder={sortOrder}
              onSortByChange={handleSortFieldChange}
              onSortOrderToggle={handleSortOrderToggle}
            />
          </div>

          {items.length > 0 && (
            <BatchTagBar
              t={t}
              mediaLibrary={mediaLibrary}
              selectedItems={items.filter((item) => selectedMediaIds.has(item.mediaId))}
              topGroups={topGroups}
              refreshToken={tagCatalogRefreshToken}
              onClearSelection={() => setSelectedMediaIds(new Set())}
              onApplied={handleExternalTagsChanged}
            />
          )}

          {items.length === 0 && !searching ? (
            <div data-testid="empty-results-state" className={css.emptyBox}>
              {overview && overview.counts.mediaFiles === 0
                ? t('emptyLibraryState')
                : t('emptySearchState')}
            </div>
          ) : (
            <div className={css.tableWrap}>
              <table data-testid="media-results-table" className={css.table}>
                <thead>
                  <tr className={css.tableHeadRow}>
                    <th className={css.thCheck}>
                      <input
                        type="checkbox"
                        aria-label="Select all visible rows"
                        data-testid="select-all-media-checkbox"
                        checked={items.length > 0 && items.every((item) => selectedMediaIds.has(item.mediaId))}
                        onChange={(ev) => {
                          if (ev.target.checked) {
                            setSelectedMediaIds(new Set(items.map((item) => item.mediaId)));
                          } else {
                            setSelectedMediaIds(new Set());
                          }
                        }}
                      />
                    </th>
                    <th className={cx(css.th, css.thNowrap)}>{t('colCatalogDate')}</th>
                    <th className={css.th}>{t('colFileAndTitle')}</th>
                    <th className={css.th}>{t('colTags')}</th>
                    <th className={cx(css.th, css.thNowrap)}>{t('colStatus')}</th>
                    <th className={cx(css.th, css.thNowrap)}>{t('colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const isOpening = pendingMediaId === `open:${item.mediaId}`;
                    const isRevealing = pendingMediaId === `reveal:${item.mediaId}`;
                    return (
                      <tr
                        key={item.mediaId}
                        tabIndex={0}
                        data-testid={`media-row-${item.mediaId}`}
                        onClick={(ev) => {
                          const target = ev.target as HTMLElement | null;
                          if (target?.closest('button, input, a, select, textarea')) return;
                          if (window.getSelection()?.toString()) return;
                          toggleMediaSelected(item.mediaId);
                        }}
                        onContextMenu={(ev) => handleRowContextMenu(ev, item)}
                        onKeyDown={(ev) => handleRowKeyDown(ev, item)}
                        className={cx(
                          css.tableRow,
                          selectedMediaIds.has(item.mediaId) && css.tableRowSelected,
                        )}
                      >
                        <td className={css.tdCheck}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.filename}`}
                            data-testid={`select-media-checkbox-${item.mediaId}`}
                            checked={selectedMediaIds.has(item.mediaId)}
                            onChange={() => toggleMediaSelected(item.mediaId)}
                            onClick={(ev) => ev.stopPropagation()}
                          />
                        </td>
                        <td className={cx(css.td, css.tdCatalog)}>
                          <div>
                            <strong>{item.catalogNumber ? <code>{item.catalogNumber}</code> : '—'}</strong>
                          </div>
                          <div className={css.mutedSm}>{item.mediaDate ?? '—'}</div>
                        </td>
                        <td className={css.td}>
                          <div>
                            <strong>
                              {item.title ? `${item.title} (${item.filename})` : item.filename}
                            </strong>
                          </div>
                          <code className={css.pathCode}>{item.relativePath}</code>
                        </td>
                        <td className={cx(css.td, css.tdTags)}>
                          <div className={css.rowTight}>
                            {item.tags.map((tag) => {
                              const live = availableTags.find((entry) => entry.id === tag.id);
                              const descCount = live?.activeDescendantCount ?? tag.activeDescendantCount ?? 0;
                              const visualSource = {
                                kind: tag.kind ?? live?.kind,
                                topGroupColorSlot:
                                  tag.topGroupColorSlot !== undefined
                                    ? tag.topGroupColorSlot
                                    : live?.topGroupColorSlot,
                                topGroupNames:
                                  tag.topGroupNames && tag.topGroupNames.length > 0
                                    ? tag.topGroupNames
                                    : live?.topGroupNames,
                              };
                              return (
                                <button
                                  key={tag.id}
                                  type="button"
                                  data-testid={`media-row-tag-${item.mediaId}-${tag.id}`}
                                  title={buildTagVisualTooltip(tag.name, visualSource, t)}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    toggleTagSelection({
                                      id: tag.id,
                                      name: tag.name,
                                      activeDescendantCount: descCount,
                                      kind: visualSource.kind,
                                      topGroupColorSlot: visualSource.topGroupColorSlot,
                                      topGroupNames: visualSource.topGroupNames,
                                    });
                                  }}
                                  onContextMenu={(ev) => {
                                    ev.preventDefault();
                                    ev.stopPropagation();
                                    setContextMenu(null);
                                    setTagContextMenu({
                                      kind: 'tag',
                                      tagId: tag.id,
                                      tagName: tag.name,
                                      tagKind: visualSource.kind,
                                      revision: live?.revision,
                                      x: ev.clientX,
                                      y: ev.clientY,
                                    });
                                  }}
                                  className={cx(css.pillChip, getTagSemanticChipClass(visualSource))}
                                >
                                  {tag.name}
                                  {descCount > 0 ? (
                                    <span
                                      data-testid={`media-row-tag-descendant-badge-${item.mediaId}-${tag.id}`}
                                      className={css.subCountBadge}
                                    >
                                      {t('tagDescendantCountHint').replace('{count}', String(descCount))}
                                    </span>
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </td>
                        <td className={cx(css.td, css.tdNowrap)}>{renderStatusBadge(item.status)}</td>
                        <td className={cx(css.td, css.tdActions)}>
                          <div className={css.rowActionGroup}>
                            <button
                              type="button"
                              data-testid={`open-media-btn-${item.mediaId}`}
                              title={t('openBtn')}
                              disabled={isOpening || isRevealing}
                              onClick={() => void handleAction('open', item.mediaId)}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('openShortBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`reveal-media-btn-${item.mediaId}`}
                              title={t('revealBtn')}
                              disabled={isOpening || isRevealing}
                              onClick={() => void handleAction('reveal', item.mediaId)}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('revealShortBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`backfill-media-btn-${item.mediaId}`}
                              title={t('toggleBackfillPanel')}
                              disabled={isOpening || isRevealing}
                              onClick={() => openBackfillForMedia(item.mediaId)}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('backfillBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`move-media-btn-${item.mediaId}`}
                              title={t('moveBtn')}
                              disabled={isDegraded || isOpening || isRevealing || fileOpBusy}
                              onClick={() => openMoveDialog(item)}
                              className={cx(css.btn, css.btnSm)}
                            >
                              {t('moveBtn')}
                            </button>
                            <button
                              type="button"
                              data-testid={`delete-media-btn-${item.mediaId}`}
                              title={t('deleteBtn')}
                              disabled={isDegraded || isOpening || isRevealing || fileOpBusy}
                              onClick={() => openDeleteDialog(item)}
                              className={cx(css.btn, css.btnSm, css.btnDanger)}
                            >
                              {t('deleteBtn')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Keyset Pagination Load More Button */}
          {nextCursor ? (
            <div className={css.loadMoreWrap}>
              <button
                type="button"
                data-testid="load-more-btn"
                disabled={loadingMore || searching}
                onClick={() => void executeSearch({ cursor: nextCursor, append: true })}
                className={css.btn}
              >
                {loadingMore ? t('loadingMoreBtn') : t('loadMoreBtn')}
              </button>
            </div>
          ) : null}
        </section>
      </div>

      {/* Floating Right-Click Context Menu */}
      {contextMenu ? (
        <div
          ref={contextMenuRef}
          role="menu"
          data-testid="media-row-context-menu"
          onClick={(ev) => ev.stopPropagation()}
          style={{
            top: `${contextMenu.y}px`,
            left: `${contextMenu.x}px`,
          }}
          className={css.contextMenu}
        >
          <div className={css.contextMenuHeader}>
            {contextMenu.filename} (#{contextMenu.mediaId})
          </div>
          <button
            type="button"
            role="menuitem"
            data-testid="context-menu-open-btn"
            onClick={() => void handleAction('open', contextMenu.mediaId)}
            className={css.contextMenuItem}
          >
            {t('contextMenuOpen')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="context-menu-reveal-btn"
            onClick={() => void handleAction('reveal', contextMenu.mediaId)}
            className={css.contextMenuItem}
          >
            {t('contextMenuReveal')}
          </button>
          <div className={css.contextMenuDivider} />
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-backfill-media"
            onClick={() => openBackfillForMedia(contextMenu.mediaId)}
            className={css.contextMenuItem}
          >
            {t('contextMenuBackfill')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-move-media"
            disabled={isDegraded || fileOpBusy}
            onClick={() => openMoveDialog(contextMenu.item)}
            className={css.contextMenuItem}
          >
            {t('contextMenuMove')}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="ctx-delete-media"
            disabled={isDegraded || fileOpBusy}
            onClick={() => openDeleteDialog(contextMenu.item)}
            className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
          >
            {t('contextMenuDelete')}
          </button>
        </div>
      ) : null}

      {/* Right-Click Context Menu for Tag Pills & Top-Level Groups */}
      {tagContextMenu ? (() => {
        if (tagContextMenu.kind === 'group') {
          const g = tagContextMenu.group;
          const idx = topGroups.findIndex((item) => item.groupKey === g.groupKey);
          return (
            <div
              ref={tagContextMenuRef}
              role="menu"
              data-testid="tag-context-menu"
              style={{ left: tagContextMenu.x, top: tagContextMenu.y }}
              className={css.contextMenu}
            >
              <div className={css.contextMenuHead}>{getTopGroupLabel(g, t)}</div>
              {g.type === 'category' && g.tagId !== null ? (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="tag-ctx-filter-group"
                  onClick={() => {
                    setTagContextMenu(null);
                    toggleTagSelection({
                      id: g.tagId!,
                      name: g.tagName ?? g.groupKey,
                      topGroupColorSlot: g.colorSlot,
                    });
                  }}
                  className={css.contextMenuItem}
                >
                  {t('tagCtxFilterByGroup')}
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                data-testid="tag-ctx-move-left"
                disabled={isDegraded || idx <= 0}
                onClick={() => void handleMoveTopGroupStep(g.groupKey, -1)}
                className={css.contextMenuItem}
              >
                {t('tagCtxMoveLeft')}
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="tag-ctx-move-right"
                disabled={isDegraded || idx < 0 || idx >= topGroups.length - 1}
                onClick={() => void handleMoveTopGroupStep(g.groupKey, 1)}
                className={css.contextMenuItem}
              >
                {t('tagCtxMoveRight')}
              </button>
              {g.type === 'category' && g.tagId !== null ? (
                <>
                  <div className={css.contextMenuDivider} />
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="tag-ctx-unpin-group"
                    disabled={isDegraded}
                    onClick={() => void handleSetTagTopGroupFromLibrary(g.tagId!, false)}
                    className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
                  >
                    {t('tagCtxUnpinTop')}
                  </button>
                </>
              ) : null}
            </div>
          );
        }

        const isStructural =
          tagContextMenu.tagKind === 'performer' ||
          tagContextMenu.tagKind === 'seller' ||
          tagContextMenu.tagKind === 'studio';
        const isPinned = topGroups.some(
          (g) => g.type === 'category' && g.tagId === tagContextMenu.tagId,
        );
        return (
          <div
            ref={tagContextMenuRef}
            role="menu"
            data-testid="tag-context-menu"
            style={{ left: tagContextMenu.x, top: tagContextMenu.y }}
            className={css.contextMenu}
          >
            <div className={css.contextMenuHead}>{tagContextMenu.tagName}</div>
            {isStructural ? (
              <button type="button" role="menuitem" disabled className={css.contextMenuItem}>
                {t('tagCtxStructuralHint')}
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                data-testid="tag-ctx-toggle-pin"
                disabled={isDegraded}
                onClick={() =>
                  void handleSetTagTopGroupFromLibrary(
                    tagContextMenu.tagId,
                    !isPinned,
                    tagContextMenu.revision,
                  )
                }
                className={cx(css.contextMenuItem, isPinned && css.contextMenuItemDanger)}
              >
                {isPinned ? t('tagCtxUnpinTop') : t('tagCtxPinTop')}
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              data-testid="tag-ctx-manage-tag"
              onClick={() => openTagInManagement(tagContextMenu.tagId)}
              className={css.contextMenuItem}
            >
              {t('tagCtxManageTag')}
            </button>
          </div>
        );
      })() : null}

      <MediaFileDialogs
        t={t}
        mediaLibrary={mediaLibrary}
        moveTarget={moveTarget}
        deleteTarget={deleteTarget}
        isDegraded={isDegraded}
        onCloseMove={closeMoveDialog}
        onCloseDelete={closeDeleteDialog}
        onBusyChange={setFileOpBusy}
        onRevisionConflict={handleFileOpRevisionConflict}
        onMoveSuccess={handleMoveSuccess}
        onDeleteSuccess={handleDeleteSuccess}
        onProbeRecovered={handleProbeRecovered}
      />
    </div>
  );
}
