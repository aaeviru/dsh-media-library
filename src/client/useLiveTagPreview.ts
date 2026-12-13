import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MediaLibraryNamespace } from './namespace.ts';
import {
  buildDraftTagRequestKey,
  EMPTY_LIVE_TAG_PREVIEW_STATE,
  removeTagPreviewEntriesByName,
  TagPreviewRequestTracker,
  type LiveTagPreviewState,
} from './tag-draft-preview.ts';

export const DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS = 150;

export interface UseLiveTagPreviewOptions {
  readonly mediaLibrary: Pick<MediaLibraryNamespace, 'previewTagNames'>;
  readonly scopeKey: string | null;
  readonly tagNames: readonly string[];
  readonly debounceMs?: number;
}

export interface UseLiveTagPreviewResult {
  readonly liveState: LiveTagPreviewState;
  readonly requestKey: string;
  readonly reset: (scheduleRefresh?: boolean) => void;
  readonly dropEntryByName: (rawName: string) => void;
}

/**
 * Shared debounced `previewTagNames` RPC hook with monotonic sequence cancellation,
 * empty-list / empty-scope short-circuiting, and unmount cleanup.
 */
export function useLiveTagPreview({
  mediaLibrary,
  scopeKey,
  tagNames,
  debounceMs = DEFAULT_LIVE_TAG_PREVIEW_DEBOUNCE_MS,
}: UseLiveTagPreviewOptions): UseLiveTagPreviewResult {
  const [liveState, setLiveState] = useState<LiveTagPreviewState>(EMPTY_LIVE_TAG_PREVIEW_STATE);
  const [refreshTick, setRefreshTick] = useState(0);

  const trackerRef = useRef<TagPreviewRequestTracker | null>(null);
  if (trackerRef.current === null) {
    trackerRef.current = new TagPreviewRequestTracker();
  }

  const requestKey = useMemo(() => buildDraftTagRequestKey(tagNames), [tagNames]);
  const tagNamesRef = useRef<readonly string[]>(tagNames);
  tagNamesRef.current = tagNames;
  const mediaLibraryRef = useRef(mediaLibrary);
  mediaLibraryRef.current = mediaLibrary;
  const previewTagNamesFn = mediaLibrary.previewTagNames;

  useEffect(() => {
    const tracker = trackerRef.current!;
    const names = tagNamesRef.current;
    if (!scopeKey || names.length === 0 || requestKey === '[]') {
      tracker.invalidate();
      setLiveState((prev) => (prev === EMPTY_LIVE_TAG_PREVIEW_STATE ? prev : EMPTY_LIVE_TAG_PREVIEW_STATE));
      return;
    }

    let cancelled = false;
    const seq = tracker.next();
    setLiveState({ status: 'pending', requestKey, entries: [] });

    const timer = setTimeout(() => {
      void mediaLibraryRef.current
        .previewTagNames({ names })
        .then((res) => {
          if (cancelled || !tracker.isCurrent(seq)) return;
          if (!res.ok) {
            setLiveState({
              status: 'unavailable',
              requestKey,
              entries: [],
            });
            return;
          }
          setLiveState({
            status: 'ready',
            requestKey,
            entries: res.value,
          });
        })
        .catch(() => {
          if (cancelled || !tracker.isCurrent(seq)) return;
          setLiveState({
            status: 'unavailable',
            requestKey,
            entries: [],
          });
        });
    }, debounceMs);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [previewTagNamesFn, scopeKey, requestKey, debounceMs, refreshTick]);

  const reset = useCallback((scheduleRefresh = false) => {
    trackerRef.current?.invalidate();
    setLiveState(EMPTY_LIVE_TAG_PREVIEW_STATE);
    if (scheduleRefresh) {
      setRefreshTick((tick) => tick + 1);
    }
  }, []);

  const dropEntryByName = useCallback((rawName: string) => {
    setLiveState((prev) => ({
      ...prev,
      entries: removeTagPreviewEntriesByName(prev.entries, rawName),
    }));
  }, []);

  return {
    liveState,
    requestKey,
    reset,
    dropEntryByName,
  };
}
