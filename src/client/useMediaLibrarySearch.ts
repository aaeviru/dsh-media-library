import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AmbiguousAliasWarning,
  CatalogMatchMode,
  MediaFileStatus,
  MediaSearchItem,
  MediaSortField,
  MediaSortOrder,
  TagKind,
  TagSummary,
  TopTagGroup,
} from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import {
  MediaSearchCoordinator,
  type SearchCoordinatorCallbacks,
  type SearchExecutionOptions,
} from './ui/search-coordinator.ts';

type Translate = (key: MediaLibraryKey) => string;

export interface SelectedFilterTag {
  readonly id: number;
  readonly name: string;
  readonly activeDescendantCount?: number | undefined;
  readonly kind?: TagKind | undefined;
  readonly topGroupColorSlot?: number | null | undefined;
  readonly topGroupNames?: readonly string[] | undefined;
}

export interface UseMediaLibrarySearchOptions {
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
}

/**
 * Owns MediaSearchCoordinator plus all library filter, tag suggestion, top-group, sort, and
 * keyset pagination state. Discards out-of-order `listTags` responses via a monotonic sequence guard.
 */
export function useMediaLibrarySearch({ t, mediaLibrary }: UseMediaLibrarySearchOptions) {
  const [keyword, setKeyword] = useState('');
  const [catalogNumber, setCatalogNumber] = useState('');
  const [catalogMatchMode, setCatalogMatchMode] = useState<CatalogMatchMode>('exact');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [tagSearchInput, setTagSearchInput] = useState('');
  const [topGroups, setTopGroups] = useState<readonly TopTagGroup[]>([]);
  const [activeTopGroupKey, setActiveTopGroupKey] = useState<string>('all');
  const [availableTags, setAvailableTags] = useState<readonly TagSummary[]>([]);
  const [tagAmbiguousAliases, setTagAmbiguousAliases] = useState<readonly AmbiguousAliasWarning[]>([]);
  const [selectedTags, setSelectedTags] = useState<readonly SelectedFilterTag[]>([]);
  const [untaggedOnly, setUntaggedOnly] = useState(false);
  const [sortBy, setSortBy] = useState<MediaSortField>('media_date');
  const [sortOrder, setSortOrder] = useState<MediaSortOrder>('desc');

  const [items, setItems] = useState<readonly MediaSearchItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalMatching, setTotalMatching] = useState(0);
  const [searchElapsedMs, setSearchElapsedMs] = useState(0);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadTagsSeqRef = useRef(0);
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
      return;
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
        return;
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

  const refreshAll = useCallback(
    async (loadMetadata: () => Promise<void>) => {
      await coordinator.refreshAll({
        loadMetadata: async () => {
          await Promise.all([loadMetadata(), loadTopGroups()]);
        },
        loadTags,
        searchCallbacks: createSearchCallbacks(),
      });
    },
    [coordinator, loadTopGroups, loadTags, createSearchCallbacks],
  );

  const reloadCurrentTags = useCallback(
    () => loadTags(coordinator.getDraft().tagSearchInput),
    [coordinator, loadTags],
  );

  const refreshAfterTagsChanged = useCallback(async () => {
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
          .catch(() => undefined),
      );
    }
    await Promise.all(tasks);
  }, [coordinator, loadTopGroups, loadTags, executeSearch, mediaLibrary]);

  useEffect(() => {
    void loadTags(tagSearchInput);
  }, [tagSearchInput, loadTags]);

  const updateItemStatus = useCallback((mediaId: string, nextStatus: MediaFileStatus) => {
    setItems((prev) =>
      prev.map((it) => (it.mediaId === mediaId ? { ...it, status: nextStatus } : it)),
    );
  }, []);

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

  return {
    keyword,
    setKeyword,
    catalogNumber,
    setCatalogNumber,
    catalogMatchMode,
    setCatalogMatchMode,
    dateFrom,
    setDateFrom,
    dateTo,
    setDateTo,
    tagSearchInput,
    setTagSearchInput,
    topGroups,
    setTopGroups,
    activeTopGroupKey,
    setActiveTopGroupKey,
    availableTags,
    tagAmbiguousAliases,
    selectedTags,
    untaggedOnly,
    sortBy,
    sortOrder,
    items,
    nextCursor,
    totalMatching,
    searchElapsedMs,
    searching,
    loadingMore,
    loadError,
    setLoadError,
    executeSearch,
    refreshAll,
    reloadCurrentTags,
    refreshAfterTagsChanged,
    updateItemStatus,
    toggleTagSelection,
    handleSortFieldChange,
    handleSortOrderToggle,
    handleToggleUntaggedOnly,
    handleResetFilters,
  };
}

export type MediaLibrarySearchState = ReturnType<typeof useMediaLibrarySearch>;
