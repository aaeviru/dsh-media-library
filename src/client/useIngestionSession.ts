import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeTagName } from '../domain/normalize.ts';
import type {
  IngestionManifest,
  IngestionTask,
  ManifestPerformerPreview,
  NormalTagPreviewEntry,
  PerformerAliasRecord,
  PerformerReviewItem,
  StagingFileItem,
} from '../types.ts';
import {
  buildPerformerPreviewKey,
  buildServerDraftFields,
  findFrozenManifests,
  findSelectedStagingEntry,
  reconcileStagingEntries,
  shouldPollIngestionServer,
  type DraftFields,
  type UnifiedStagingEntry,
} from './ingestion-model.ts';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { isSafeHttpUrl } from './safe-http-url.ts';
import {
  buildDraftTagPreviewSources,
  parseDraftTagNames,
  pruneTagPreviewEntries,
  resolveDraftTagPills,
  TagPreviewRequestTracker,
  upsertTagPreviewEntry,
} from './tag-draft-preview.ts';
import type { DraftTagChange } from './ui/DraftTagEditor.tsx';
import { useLiveTagPreview } from './useLiveTagPreview.ts';

type Translate = (key: MediaLibraryKey) => string;

export type IngestionBusyOp = null | 'scan' | 'fetch' | 'play' | 'approve' | 'delete';

const sessionCache: {
  stagedFiles: readonly StagingFileItem[];
  targetSubdir: string;
  autoDateSubdir: boolean;
  hasScannedOnce: boolean;
  selectedKey: string | null;
  dirtyDrafts: Record<string, DraftFields>;
  lastSeenTaskId: number;
  showPerformerDrawer: boolean;
} = {
  stagedFiles: [],
  targetSubdir: 'ingested',
  autoDateSubdir: true,
  hasScannedOnce: false,
  selectedKey: null,
  dirtyDrafts: {},
  lastSeenTaskId: 0,
  showPerformerDrawer: false,
};

const toErrorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface UseIngestionSessionOptions {
  readonly t: Translate;
  readonly mediaLibrary: MediaLibraryNamespace;
  readonly active?: boolean | undefined;
  readonly onCommitted: () => void;
}

export function useIngestionSession({
  t,
  mediaLibrary,
  active = true,
  onCommitted,
}: UseIngestionSessionOptions) {
  const [stagedFiles, setStagedFiles] = useState<readonly StagingFileItem[]>(() => sessionCache.stagedFiles);
  const [targetSubdir, setTargetSubdir] = useState<string>(() => sessionCache.targetSubdir);
  const [autoDateSubdir, setAutoDateSubdir] = useState<boolean>(() => sessionCache.autoDateSubdir);
  const [manifests, setManifests] = useState<readonly IngestionManifest[]>([]);
  const [tasks, setTasks] = useState<readonly IngestionTask[]>([]);
  const [performerAliases, setPerformerAliases] = useState<readonly PerformerAliasRecord[]>([]);
  const [pendingQueue, setPendingQueue] = useState<readonly PerformerReviewItem[]>([]);
  const [performerPreview, setPerformerPreview] = useState<ManifestPerformerPreview | null>(null);
  const [showPerformerDrawer, setShowPerformerDrawerState] = useState<boolean>(() => sessionCache.showPerformerDrawer);
  const [selectedKey, setSelectedKeyState] = useState<string | null>(() => sessionCache.selectedKey);
  const [dirtyDrafts, setDirtyDrafts] = useState<Record<string, DraftFields>>(() => ({ ...sessionCache.dirtyDrafts }));
  const [executing, setExecuting] = useState<{ op: 'commit' | 'reconcile'; key: string | null } | null>(null);
  const [busyOp, setBusyOp] = useState<IngestionBusyOp>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fetchErrorSourceUrl, setFetchErrorSourceUrl] = useState<string | null>(null);
  const [pickedTagEntries, setPickedTagEntries] = useState<readonly NormalTagPreviewEntry[]>([]);
  const [tagDraftModified, setTagDraftModified] = useState<boolean>(() =>
    Boolean(sessionCache.selectedKey && sessionCache.dirtyDrafts[sessionCache.selectedKey]),
  );
  const [pageVisible, setPageVisible] = useState<boolean>(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [previewEpoch, setPreviewEpoch] = useState(0);
  const performerPreviewTrackerRef = useRef<TagPreviewRequestTracker | null>(null);
  if (performerPreviewTrackerRef.current === null) {
    performerPreviewTrackerRef.current = new TagPreviewRequestTracker();
  }
  const serverStateSeqRef = useRef(0);
  const manifestsSeqRef = useRef(0);
  const lastAppliedManifestSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const hasInitializedRef = useRef(false);
  const prevActiveRef = useRef(active);
  const lastPreviewKeyRef = useRef<string | null>(null);
  const loadedPreviewManifestIdRef = useRef<number | null>(null);

  const togglePerformerDrawer = () => {
    setShowPerformerDrawerState((prev) => {
      const next = !prev;
      sessionCache.showPerformerDrawer = next;
      return next;
    });
  };

  const handlePanelError = useCallback((msg: string | null) => {
    setError(msg);
    setFetchErrorSourceUrl(null);
  }, []);

  const clearError = useCallback(() => handlePanelError(null), [handlePanelError]);

  const setSelectedKey = useCallback((next: string | null) => {
    const changed = sessionCache.selectedKey !== next;
    sessionCache.selectedKey = next;
    setSelectedKeyState(next);
    if (changed) {
      setConfirmDeleteKey(null);
      setFetchErrorSourceUrl(null);
    }
  }, []);

  const updateDraft = useCallback((key: string, patch: Partial<DraftFields>, fallback: DraftFields) => {
    if (patch.tagsText !== undefined) setTagDraftModified(true);
    setDirtyDrafts((prev) => {
      const nextDraft = { ...(prev[key] ?? fallback), ...patch };
      if (
        nextDraft.title === fallback.title &&
        nextDraft.mediaDate === fallback.mediaDate &&
        nextDraft.tagsText === fallback.tagsText
      ) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        sessionCache.dirtyDrafts = next;
        return next;
      }
      const next = { ...prev, [key]: nextDraft };
      sessionCache.dirtyDrafts = next;
      return next;
    });
  }, []);

  const clearDraft = (key: string) => {
    setDirtyDrafts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      sessionCache.dirtyDrafts = next;
      return next;
    });
  };

  const runningHostTask = useMemo(
    () =>
      tasks.find((task) => task.status === 'running' && task.op !== 'fetch') ??
      tasks.find((task) => task.status === 'running') ??
      null,
    [tasks],
  );
  const busy = busyOp !== null;
  const executionBusy = executing !== null || tasks.some((task) => task.status === 'running' && task.op !== 'fetch');
  const frozenManifests = useMemo(() => findFrozenManifests(manifests, tasks), [manifests, tasks]);
  const frozenManifestIds = useMemo(() => frozenManifests.map((m) => m.id), [frozenManifests]);
  const frozenPerformerNames = useMemo(() => frozenManifests.flatMap((m) => m.actresses), [frozenManifests]);

  const reloadServerState = useCallback(
    async (options?: { readonly fromPoll?: boolean }) => {
      const fromPoll = Boolean(options?.fromPoll);
      if (fromPoll && pollInFlightRef.current) return;
      const seq = ++serverStateSeqRef.current;
      const manifestSeq = ++manifestsSeqRef.current;
      if (fromPoll) pollInFlightRef.current = true;
      try {
        const [mRes, tRes, paRes, pqRes, statusRes] = await Promise.all([
          mediaLibrary.listIngestionManifests(),
          mediaLibrary.listIngestionTasks(),
          mediaLibrary.listPerformerAliases(),
          mediaLibrary.listPerformerReviewQueue({ status: 'pending' }),
          mediaLibrary.spikeStatus(),
        ]);
        if (unmountedRef.current || seq !== serverStateSeqRef.current) return;
        if (statusRes.ok) {
          if (typeof statusRes.value.ingestionTargetSubdir === 'string') {
            sessionCache.targetSubdir = statusRes.value.ingestionTargetSubdir;
            setTargetSubdir(statusRes.value.ingestionTargetSubdir);
          }
          if (typeof statusRes.value.ingestionAutoDateSubdir === 'boolean') {
            sessionCache.autoDateSubdir = statusRes.value.ingestionAutoDateSubdir;
            setAutoDateSubdir(statusRes.value.ingestionAutoDateSubdir);
          }
        }
        if (mRes.ok) {
          if (manifestSeq > lastAppliedManifestSeqRef.current) {
            lastAppliedManifestSeqRef.current = manifestSeq;
            setManifests(mRes.value);
          }
        } else {
          handlePanelError(mRes.error.message || t('rpcError'));
        }
        if (paRes.ok) setPerformerAliases(paRes.value);
        if (pqRes.ok) setPendingQueue(pqRes.value);
        if (tRes.ok) {
          setTasks(tRes.value);
          const latest = tRes.value[0];
          if (latest && latest.status !== 'running' && latest.id > sessionCache.lastSeenTaskId) {
            sessionCache.lastSeenTaskId = latest.id;
            if (latest.status === 'succeeded') {
              setMessage(latest.message);
            } else {
              setError(latest.message);
              if (latest.op !== 'fetch') setFetchErrorSourceUrl(null);
            }
          }
        }
      } catch (err) {
        if (!unmountedRef.current && seq === serverStateSeqRef.current) {
          handlePanelError(toErrorMessage(err));
        }
      } finally {
        if (fromPoll) pollInFlightRef.current = false;
      }
    },
    [mediaLibrary, t, handlePanelError],
  );

  const runScan = useCallback(
    async (silent: boolean) => {
      const scanSeq = ++scanSeqRef.current;
      const manifestSeq = ++manifestsSeqRef.current;
      if (!silent) {
        setBusyOp('scan');
        setMessage(null);
        clearError();
      }
      try {
        const res = await mediaLibrary.scanStagingFiles();
        if (unmountedRef.current || scanSeq !== scanSeqRef.current) return;
        if (!res.ok) {
          if (!silent) setError(res.error.message || t('rpcError'));
          return;
        }
        if (manifestSeq > lastAppliedManifestSeqRef.current) {
          lastAppliedManifestSeqRef.current = manifestSeq;
          setManifests(res.value.manifests);
        }
        sessionCache.targetSubdir = res.value.targetSubdir;
        setTargetSubdir(res.value.targetSubdir);
        if (typeof res.value.autoDateSubdir === 'boolean') {
          sessionCache.autoDateSubdir = res.value.autoDateSubdir;
          setAutoDateSubdir(res.value.autoDateSubdir);
        }
        if (res.value.ok) {
          sessionCache.stagedFiles = res.value.files;
          sessionCache.hasScannedOnce = true;
          setStagedFiles(res.value.files);
          if (!silent) {
            setMessage(`Scanned ${res.value.files.length} file(s) in ${res.value.elapsedMs} ms (${res.value.stagingDir})`);
          }
        } else if (!silent) {
          setError(res.value.error ?? 'Scan failed');
        }
      } catch (err) {
        if (!unmountedRef.current && !silent) setError(toErrorMessage(err));
      } finally {
        if (!unmountedRef.current && !silent) setBusyOp(null);
      }
    },
    [mediaLibrary, t, clearError],
  );

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      serverStateSeqRef.current += 1;
      manifestsSeqRef.current += 1;
      scanSeqRef.current += 1;
      performerPreviewTrackerRef.current?.invalidate();
    };
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibilityChange = () => {
      const visible = document.visibilityState !== 'hidden';
      setPageVisible(visible);
      if (visible && activeRef.current) {
        void reloadServerState();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [reloadServerState]);

  useEffect(() => {
    if (!hasInitializedRef.current) {
      if (!active) return;
      hasInitializedRef.current = true;
      prevActiveRef.current = true;
      void reloadServerState();
      if (sessionCache.hasScannedOnce) void runScan(true);
      return;
    }
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (active && !wasActive) {
      void reloadServerState();
    }
  }, [active, reloadServerState, runScan]);

  const shouldPoll = shouldPollIngestionServer({
    active,
    pageVisible,
    hasRunningHostTask: runningHostTask !== null,
    hasLocalExecution: executing !== null,
    busyOp,
  });

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      void reloadServerState({ fromPoll: true });
    }, 1200);
    return () => clearInterval(timer);
  }, [shouldPoll, reloadServerState]);

  const entries = useMemo<UnifiedStagingEntry[]>(
    () => reconcileStagingEntries(stagedFiles, manifests, frozenManifests),
    [stagedFiles, manifests, frozenManifests],
  );
  const selected = useMemo(() => findSelectedStagingEntry(entries, selectedKey), [entries, selectedKey]);
  const selectedManifestId = selected?.manifest?.id ?? null;
  const selectedEntryKey = selected?.key ?? null;

  useEffect(() => {
    if (!selected || !selectedKey || selected.key === selectedKey) return;
    const oldKey = selectedKey;
    const nextKey = selected.key;
    setSelectedKey(nextKey);
    setDirtyDrafts((prev) => {
      if (!(oldKey in prev) || nextKey in prev) return prev;
      const next = { ...prev, [nextKey]: prev[oldKey]! };
      delete next[oldKey];
      sessionCache.dirtyDrafts = next;
      return next;
    });
  }, [selected, selectedKey, setSelectedKey]);

  const performerPreviewKey = useMemo(
    () => buildPerformerPreviewKey(selected?.manifest ?? null, performerAliases, pendingQueue),
    [selected, performerAliases, pendingQueue],
  );

  const reloadSelectedPreview = useCallback(
    async (force = false) => {
      const tracker = performerPreviewTrackerRef.current!;
      if (selectedManifestId === null || performerPreviewKey === null) {
        tracker.invalidate();
        lastPreviewKeyRef.current = null;
        loadedPreviewManifestIdRef.current = null;
        setPerformerPreview(null);
        return;
      }
      if (
        !force &&
        lastPreviewKeyRef.current === performerPreviewKey &&
        loadedPreviewManifestIdRef.current === selectedManifestId
      ) {
        tracker.invalidate();
        return;
      }
      const requestedKey = performerPreviewKey;
      const requestedManifestId = selectedManifestId;
      const seq = tracker.next();
      try {
        const res = await mediaLibrary.previewManifestPerformers({ manifestId: requestedManifestId });
        if (!unmountedRef.current && tracker.isCurrent(seq) && res.ok) {
          lastPreviewKeyRef.current = requestedKey;
          loadedPreviewManifestIdRef.current = requestedManifestId;
          setPerformerPreview(res.value);
        }
      } catch {
        return;
      }
    },
    [mediaLibrary, selectedManifestId, performerPreviewKey],
  );

  useEffect(() => {
    if (!active) return;
    void reloadSelectedPreview(false);
  }, [active, reloadSelectedPreview, previewEpoch]);

  const serverFallback = useMemo(
    () => buildServerDraftFields(selected, performerPreview, selectedManifestId),
    [selected, performerPreview, selectedManifestId],
  );
  const selectedFrozen = Boolean(
    selected &&
      (executing?.key === selected.key ||
        (selected.manifest && frozenManifestIds.includes(selected.manifest.id))),
  );
  const activeDraft = selected
    ? dirtyDrafts[selected.key] ?? (selectedKey ? dirtyDrafts[selectedKey] : undefined) ?? serverFallback
    : serverFallback;

  const draftTagList = useMemo(() => parseDraftTagNames(activeDraft.tagsText), [activeDraft.tagsText]);
  const {
    liveState: liveTagPreviewState,
    requestKey: draftTagRequestKey,
    reset: resetLiveTagPreview,
    dropEntryByName: dropLiveTagPreviewEntry,
  } = useLiveTagPreview({
    mediaLibrary,
    scopeKey: selectedEntryKey,
    tagNames: draftTagList,
  });

  const resetTagPreviewCaches = (scheduleRefresh = false, modified = false) => {
    resetLiveTagPreview(scheduleRefresh);
    setPickedTagEntries([]);
    setTagDraftModified(modified);
  };

  useEffect(() => {
    setPickedTagEntries([]);
    setTagDraftModified(Boolean(selectedEntryKey && sessionCache.dirtyDrafts[selectedEntryKey]));
  }, [selectedEntryKey]);

  useEffect(() => {
    if (!selectedEntryKey || draftTagList.length === 0) {
      setPickedTagEntries((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    setPickedTagEntries((prev) => pruneTagPreviewEntries(prev, draftTagList));
  }, [selectedEntryKey, draftTagRequestKey, draftTagList]);

  const sortedTagPills = useMemo(
    () =>
      resolveDraftTagPills(
        draftTagList,
        buildDraftTagPreviewSources({
          manifestTags: selected?.manifest?.tags,
          performerPreview,
          selectedManifestId,
          pickedTagEntries,
          liveTagPreviewState,
          currentRequestKey: draftTagRequestKey,
          tagDraftModified,
        }),
      ),
    [
      draftTagList,
      selected,
      performerPreview,
      selectedManifestId,
      pickedTagEntries,
      liveTagPreviewState,
      draftTagRequestKey,
      tagDraftModified,
    ],
  );

  const handleDraftTagsChange = (change: DraftTagChange) => {
    if (!selected) return;
    setTagDraftModified(true);
    const activeNorms = new Set(change.tagNames.map((name) => normalizeTagName(name)).filter(Boolean));
    setPickedTagEntries((prev) => {
      const pruned = prev.filter((entry) => activeNorms.has(normalizeTagName(entry.rawName)));
      return change.pickedEntry ? upsertTagPreviewEntry(pruned, change.pickedEntry) : pruned;
    });
    if (change.pickedEntry) {
      dropLiveTagPreviewEntry(change.pickedEntry.rawName);
      if (change.pickedAlreadyPresent) resetLiveTagPreview(true);
    }
    if (!change.pickedAlreadyPresent) {
      updateDraft(selected.key, { tagsText: change.tagsText }, serverFallback);
    }
  };

  const handlePerformerChanged = (msg: string) => {
    clearError();
    setMessage(msg);
    lastPreviewKeyRef.current = null;
    loadedPreviewManifestIdRef.current = null;
    void reloadServerState().then(() => setPreviewEpoch((n) => n + 1));
  };

  const remediationCount = useMemo(
    () => performerAliases.filter((a) => a.needsRemediation).length,
    [performerAliases],
  );
  const activePerformerPreview =
    performerPreview && selectedManifestId !== null && performerPreview.manifestId === selectedManifestId
      ? performerPreview
      : null;
  const commitBlockedByPerformer = Boolean(activePerformerPreview && !activePerformerPreview.canCommit);

  const handleReconcile = async () => {
    const manifestSeq = ++manifestsSeqRef.current;
    setExecuting({ op: 'reconcile', key: null });
    setMessage(null);
    clearError();
    try {
      const res = await mediaLibrary.reconcileIngestion();
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      if (manifestSeq > lastAppliedManifestSeqRef.current) {
        lastAppliedManifestSeqRef.current = manifestSeq;
        setManifests(res.value.manifests);
      }
      if (res.value.ok) {
        setMessage(
          `Reconciled ${res.value.reconciledCount} manifest(s) (cleanup=${res.value.copiedNotDeletedFixed}, index=${res.value.movedNotIndexedFixed}, missing=${res.value.indexedButMissingMarked})`,
        );
        onCommitted();
      } else {
        setError(res.value.errors.join('; '));
      }
      await reloadServerState();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setExecuting(null);
    }
  };

  const handlePlay = async (entry: UnifiedStagingEntry) => {
    setBusyOp('play');
    setMessage(null);
    clearError();
    try {
      const res =
        entry.manifest?.state === 'indexed' && entry.manifest.indexedMediaId !== null
          ? await mediaLibrary.openMedia(String(entry.manifest.indexedMediaId))
          : await mediaLibrary.openStagingFile({ relativePath: entry.relativePath });
      if (!res.ok) setError(res.error.message || t('rpcError'));
      else if (res.value.ok) setMessage(`Opened ${entry.filename}`);
      else setError(`[${res.value.code}] ${res.value.message}`);
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusyOp(null);
    }
  };

  const handleFetch = async (entry: UnifiedStagingEntry) => {
    setBusyOp('fetch');
    setMessage(null);
    clearError();
    try {
      const res = await mediaLibrary.fetchIngestionMetadata(
        entry.manifest ? { manifestId: entry.manifest.id } : { relativePath: entry.relativePath },
      );
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      clearDraft(entry.key);
      if (res.value.manifest) {
        clearDraft(`m:${res.value.manifest.id}`);
        setSelectedKey(`m:${res.value.manifest.id}`);
      }
      resetTagPreviewCaches(false);
      performerPreviewTrackerRef.current?.invalidate();
      lastPreviewKeyRef.current = null;
      loadedPreviewManifestIdRef.current = null;
      setPerformerPreview(null);
      if (res.value.ok) {
        setMessage(`Fetched from ${res.value.provider}: ${res.value.title ?? ''}`);
      } else {
        setError(`[${res.value.category}] ${res.value.reason}`);
        setFetchErrorSourceUrl(isSafeHttpUrl(res.value.sourceUrl) ? res.value.sourceUrl.trim() : null);
      }
      await reloadServerState();
      setPreviewEpoch((n) => n + 1);
      resetLiveTagPreview(true);
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusyOp(null);
    }
  };

  const approveEntry = async (entry: UnifiedStagingEntry): Promise<IngestionManifest | null> => {
    const result = await mediaLibrary.reviewIngestion({
      manifestId: entry.manifest?.id,
      relativePath: entry.manifest ? undefined : entry.relativePath,
      decision: 'approved',
      title: activeDraft.title,
      mediaDate: activeDraft.mediaDate,
      newTagNames: parseDraftTagNames(activeDraft.tagsText),
    });
    if (!result.ok) {
      setError(result.error.message || t('rpcError'));
      return null;
    }
    const manifest = result.value.manifest;
    if (!result.value.ok || !manifest) {
      setError(result.value.message ?? result.value.code ?? 'Review failed');
      return null;
    }
    clearDraft(entry.key);
    clearDraft(`m:${manifest.id}`);
    resetTagPreviewCaches(true);
    setSelectedKey(`m:${manifest.id}`);
    return manifest;
  };

  const handleApprove = async (entry: UnifiedStagingEntry) => {
    setBusyOp('approve');
    clearError();
    try {
      if (await approveEntry(entry)) setMessage(t('ingestionApproveBtn'));
      await reloadServerState();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusyOp(null);
    }
  };

  const handleMoveAndIndex = async (entry: UnifiedStagingEntry) => {
    setExecuting({ op: 'commit', key: entry.key });
    setMessage(null);
    clearError();
    try {
      const approvedManifest = await approveEntry(entry);
      if (!approvedManifest) {
        await reloadServerState();
        return;
      }
      setExecuting({ op: 'commit', key: `m:${approvedManifest.id}` });
      const commitRes = await mediaLibrary.commitIngestion({ manifestId: approvedManifest.id });
      if (!commitRes.ok) {
        setError(commitRes.error.message || t('rpcError'));
        await reloadServerState();
        return;
      }
      if (commitRes.value.ok) {
        clearDraft(`m:${approvedManifest.id}`);
        setMessage(commitRes.value.message + (commitRes.value.warning ? ` (${commitRes.value.warning})` : ''));
        onCommitted();
      } else {
        setError(`[${commitRes.value.code ?? 'ERROR'}] ${commitRes.value.message}`);
      }
      await reloadServerState();
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setExecuting(null);
    }
  };

  const handleDeleteStagingFile = async (entry: UnifiedStagingEntry) => {
    setBusyOp('delete');
    setMessage(null);
    clearError();
    try {
      const res = await mediaLibrary.deleteStagingFile({
        manifestId: entry.manifest?.id,
        relativePath: entry.relativePath,
        expectedFileSize: entry.fileSize,
      });
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      if (!res.value.ok) {
        setError(`[${res.value.code ?? 'ERROR'}] ${res.value.message}`);
        setConfirmDeleteKey(null);
        await Promise.all([reloadServerState(), runScan(true)]);
        return;
      }
      clearDraft(entry.key);
      if (entry.manifest) clearDraft(`m:${entry.manifest.id}`);
      setConfirmDeleteKey(null);
      setSelectedKey(null);
      const nextStaged = stagedFiles.filter((f) => f.relativePath !== entry.relativePath);
      sessionCache.stagedFiles = nextStaged;
      setStagedFiles(nextStaged);
      setMessage(res.value.message);
      await Promise.all([reloadServerState(), runScan(true)]);
    } catch (err) {
      setError(toErrorMessage(err));
    } finally {
      setBusyOp(null);
    }
  };

  const busyBannerText = runningHostTask
    ? `#${runningHostTask.id} · ${t(`ingestionPhase_${runningHostTask.phase}`)} · ${runningHostTask.message}`
    : executing ? t(executing.op === 'commit' ? 'ingestionCommittingBtn' : 'ingestionReconcilingBtn')
      : busyOp === 'scan' ? t('ingestionScanningBtn')
        : busyOp === 'fetch' ? t('ingestionFetchingBtn')
          : busyOp === 'approve' ? t('ingestionApprovingBtn')
            : busyOp === 'delete' ? t('ingestionDeletingBtn') : null;

  return {
    targetSubdir, autoDateSubdir, performerAliases, pendingQueue, showPerformerDrawer,
    executing, busyOp, busy, executionBusy, runningHostTask, busyBannerText,
    confirmDeleteKey, setConfirmDeleteKey, message, setMessage, error, fetchErrorSourceUrl,
    frozenManifestIds, frozenPerformerNames, entries, selected, selectedFrozen,
    serverFallback, activeDraft, sortedTagPills, remediationCount, activePerformerPreview,
    commitBlockedByPerformer, togglePerformerDrawer, handlePanelError, setSelectedKey,
    updateDraft, runScan, handleDraftTagsChange, handlePerformerChanged, handleReconcile,
    handlePlay, handleFetch, handleApprove, handleMoveAndIndex, handleDeleteStagingFile,
  };
}
