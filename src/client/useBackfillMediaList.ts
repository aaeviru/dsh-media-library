import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MediaDetailItem,
  MediaSearchItem,
  MediaSortField,
  MediaSortOrder,
} from '../types.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';

type TranslateFn = (key: MediaLibraryKey) => string;

export interface BackfillFocusRequest {
  readonly mediaId: string;
  readonly seq: number;
}

export interface UseBackfillMediaListOptions {
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly t: TranslateFn;
  readonly focusRequest: BackfillFocusRequest | null;
  readonly onError: (message: string | null) => void;
}

export function useBackfillMediaList({
  mediaLibrary,
  t,
  focusRequest,
  onError,
}: UseBackfillMediaListOptions) {
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearchText, setAppliedSearchText] = useState('');
  const [untaggedOnly, setUntaggedOnly] = useState(true);
  const [sortBy, setSortBy] = useState<MediaSortField>('media_date');
  const [sortOrder, setSortOrder] = useState<MediaSortOrder>('desc');
  const [items, setItems] = useState<readonly MediaSearchItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalMatching, setTotalMatching] = useState(0);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selectedMediaId, setSelectedMediaId] = useState<string | null>(null);
  const [pinnedItem, setPinnedItem] = useState<MediaSearchItem | null>(null);
  const [mediaDetailsById, setMediaDetailsById] = useState<Record<string, MediaDetailItem>>({});

  const listSeqRef = useRef(0);
  const lastHandledFocusSeqRef = useRef(0);

  const loadList = useCallback(
    async (options?: {
      readonly text?: string;
      readonly untaggedOnly?: boolean;
      readonly sortBy?: MediaSortField;
      readonly sortOrder?: MediaSortOrder;
      readonly cursor?: string | null;
      readonly append?: boolean;
    }) => {
      const text = (options?.text ?? appliedSearchText).trim();
      const effectiveUntaggedOnly = options?.untaggedOnly ?? untaggedOnly;
      const effectiveSortBy = options?.sortBy ?? sortBy;
      const effectiveSortOrder = options?.sortOrder ?? sortOrder;
      const isAppend = Boolean(options?.append && options?.cursor);

      const seq = ++listSeqRef.current;
      if (isAppend) {
        setLoadingMore(true);
      } else {
        setLoadingList(true);
        setNextCursor(null);
      }
      onError(null);

      try {
        const res = await mediaLibrary.searchMedia({
          text: text || undefined,
          untaggedOnly: effectiveUntaggedOnly || undefined,
          sortBy: effectiveSortBy,
          sortOrder: effectiveSortOrder,
          cursor: isAppend ? options?.cursor ?? undefined : undefined,
          limit: 50,
        });
        if (seq !== listSeqRef.current) return;
        if (!res.ok) {
          onError(res.error.message || t('rpcError'));
          return;
        }
        setItems((prev) => (isAppend ? [...prev, ...res.value.items] : res.value.items));
        setNextCursor(res.value.nextCursor);
        setTotalMatching(res.value.totalMatching);
      } catch (err) {
        if (seq === listSeqRef.current) {
          onError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (seq === listSeqRef.current) {
          setLoadingList(false);
          setLoadingMore(false);
        }
      }
    },
    [appliedSearchText, untaggedOnly, sortBy, sortOrder, mediaLibrary, t, onError],
  );

  useEffect(() => {
    void loadList({
      text: appliedSearchText,
      untaggedOnly,
      sortBy,
      sortOrder,
    });
  }, [appliedSearchText, untaggedOnly, sortBy, sortOrder, loadList]);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === appliedSearchText) return;
    const timer = setTimeout(() => {
      setAppliedSearchText(trimmed);
    }, 200);
    return () => clearTimeout(timer);
  }, [searchInput, appliedSearchText]);

  useEffect(() => {
    if (!focusRequest || focusRequest.seq <= lastHandledFocusSeqRef.current) return;
    lastHandledFocusSeqRef.current = focusRequest.seq;
    const targetId = focusRequest.mediaId;
    setSelectedMediaId(targetId);
    onError(null);

    let cancelled = false;
    void mediaLibrary
      .getMedia({ mediaId: targetId })
      .then((res) => {
        if (cancelled || !res.ok || !res.value) return;
        const detail = res.value;
        setMediaDetailsById((prev) => ({ ...prev, [detail.mediaId]: detail }));
        setPinnedItem(detail);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [focusRequest, mediaLibrary, onError]);

  const displayList = useMemo(() => {
    if (!pinnedItem || selectedMediaId !== pinnedItem.mediaId) return items;
    if (items.some((item) => item.mediaId === pinnedItem.mediaId)) return items;
    return [pinnedItem, ...items];
  }, [items, pinnedItem, selectedMediaId]);

  const selectedMedia = useMemo<MediaSearchItem | null>(() => {
    if (!selectedMediaId) return null;
    if (mediaDetailsById[selectedMediaId]) return mediaDetailsById[selectedMediaId]!;
    const fromList = items.find((item) => item.mediaId === selectedMediaId);
    if (fromList) return fromList;
    if (pinnedItem && pinnedItem.mediaId === selectedMediaId) return pinnedItem;
    return null;
  }, [selectedMediaId, mediaDetailsById, items, pinnedItem]);

  const selectRow = useCallback(
    (item: MediaSearchItem) => {
      setPinnedItem((prev) => (prev && prev.mediaId === item.mediaId ? prev : null));
      setSelectedMediaId(item.mediaId);
      onError(null);
    },
    [onError],
  );

  const changeSearchInput = useCallback((nextValue: string) => {
    setPinnedItem(null);
    setSearchInput(nextValue);
  }, []);

  const submitSearch = useCallback(
    (clearPin = false) => {
      if (clearPin) setPinnedItem(null);
      const trimmed = searchInput.trim();
      if (trimmed !== appliedSearchText) {
        setAppliedSearchText(trimmed);
      } else {
        void loadList({ text: trimmed });
      }
    },
    [searchInput, appliedSearchText, loadList],
  );

  const toggleUntaggedOnly = useCallback(() => {
    setPinnedItem(null);
    setUntaggedOnly((prev) => !prev);
  }, []);

  const changeSortBy = useCallback((nextSortBy: MediaSortField) => {
    setPinnedItem(null);
    setSortBy(nextSortBy);
  }, []);

  const toggleSortOrder = useCallback(() => {
    setPinnedItem(null);
    setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'));
  }, []);

  const loadMore = useCallback(() => {
    if (!nextCursor) return;
    void loadList({ cursor: nextCursor, append: true });
  }, [nextCursor, loadList]);

  const recordMediaDetail = useCallback((detail: MediaDetailItem) => {
    setMediaDetailsById((prev) => ({ ...prev, [detail.mediaId]: detail }));
  }, []);

  const applyUpdatedMedia = useCallback((updatedMedia: MediaDetailItem) => {
    setMediaDetailsById((prev) => ({ ...prev, [updatedMedia.mediaId]: updatedMedia }));
    setItems((prev) =>
      prev.map((item) => (item.mediaId === updatedMedia.mediaId ? updatedMedia : item)),
    );
    setPinnedItem((prev) => (prev && prev.mediaId === updatedMedia.mediaId ? updatedMedia : prev));
  }, []);

  return {
    searchInput,
    untaggedOnly,
    sortBy,
    sortOrder,
    items,
    displayList,
    nextCursor,
    totalMatching,
    loadingList,
    loadingMore,
    selectedMediaId,
    selectedMedia,
    pinnedItem,
    selectRow,
    changeSearchInput,
    submitSearch,
    toggleUntaggedOnly,
    changeSortBy,
    toggleSortOrder,
    loadMore,
    reloadList: () => void loadList(),
    recordMediaDetail,
    applyUpdatedMedia,
  };
}
