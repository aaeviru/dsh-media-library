import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseIsoYearMonth } from '../domain/catalog-codes.ts';
import { normalizeTagName } from '../domain/normalize.ts';
import { joinRelativePath } from '../domain/paths.ts';
import type {
  IngestionManifest,
  IngestionTask,
  ManifestPerformerPreview,
  NormalTagPreviewEntry,
  PerformerAliasRecord,
  PerformerReviewItem,
  StagingFileItem,
  TagSummary,
  TopTagGroup,
} from '../types.ts';
import { PerformerDrawer, PerformerInlineCard } from './PerformerReviewSection.tsx';
import type { MediaLibraryKey } from './locales.ts';
import type { MediaLibraryNamespace } from './namespace.ts';
import { isSafeHttpUrl } from './safe-http-url.ts';
import {
  buildDraftTagPreviewSources,
  parseDraftTagNames,
  pruneTagPreviewEntries,
  removeTagPreviewEntriesByName,
  resolveDraftTagPills,
  TagPreviewRequestTracker,
  toPickedTagPreviewEntry,
  upsertTagPreviewEntry,
} from './tag-draft-preview.ts';
import { useLiveTagPreview } from './useLiveTagPreview.ts';
import { TagQuickBrowser } from './ui/TagQuickBrowser.tsx';
import { cx } from './ui/primitives.ts';
import css from './ui/styles.module.css';
import { getTagKindBadgeMeta, getTagSemanticChipClass } from './ui/tag-visuals.ts';

type Translate = (key: MediaLibraryKey) => string;

type BusyOp = null | 'scan' | 'fetch' | 'play' | 'approve' | 'delete';

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface DraftFields {
  title: string;
  mediaDate: string;
  tagsText: string;
}

// Module-level session cache so switching away from the panel or sidebar never drops
// scanned temp files, selected row, or unsubmitted title/tag drafts.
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

interface UnifiedStagingEntry {
  readonly key: string;
  readonly filename: string;
  readonly relativePath: string;
  readonly tempPath: string;
  readonly targetRelativePath: string;
  readonly catalogNumber: string | null;
  readonly fileSize: number;
  readonly manifest: IngestionManifest | null;
}

/**
 * Per-file staging review & recoverable ingestion panel (`B6`).
 * Stage 3 (Issue #49): responsive Master-Detail workbench with sticky action footer
 * and searchable TagPicker autocomplete synced with the comma-separated tag draft.
 */
export function IngestionPanel({
  t,
  mediaLibrary,
  degraded,
  topGroups,
  refreshToken = 0,
  onCommitted,
  onBlacklistChanged,
}: {
  t: Translate;
  mediaLibrary: MediaLibraryNamespace;
  degraded: boolean;
  topGroups?: readonly TopTagGroup[] | undefined;
  refreshToken?: number | undefined;
  onCommitted: () => void;
  onBlacklistChanged?: (() => void) | undefined;
}) {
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
  const [busyOp, setBusyOp] = useState<BusyOp>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fetchErrorSourceUrl, setFetchErrorSourceUrl] = useState<string | null>(null);
  const [tagPickerQuery, setTagPickerQuery] = useState('');
  const [blacklistUndo, setBlacklistUndo] = useState<{
    readonly key: string;
    readonly tagName: string;
    readonly pickedEntry: NormalTagPreviewEntry | null;
    readonly addedToBlacklist: boolean;
  } | null>(null);
  const [chipContextMenu, setChipContextMenu] = useState<{
    readonly tagName: string;
    readonly idx: number;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const chipContextMenuRef = useRef<HTMLDivElement>(null);
  const [pickedTagEntries, setPickedTagEntries] = useState<readonly NormalTagPreviewEntry[]>([]);
  const [tagDraftModified, setTagDraftModified] = useState<boolean>(() =>
    Boolean(sessionCache.selectedKey && sessionCache.dirtyDrafts[sessionCache.selectedKey]),
  );
  const performerPreviewTrackerRef = useRef<TagPreviewRequestTracker | null>(null);
  if (performerPreviewTrackerRef.current === null) {
    performerPreviewTrackerRef.current = new TagPreviewRequestTracker();
  }

  const togglePerformerDrawer = useCallback(() => {
    setShowPerformerDrawerState((prev) => {
      const next = !prev;
      sessionCache.showPerformerDrawer = next;
      return next;
    });
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    setFetchErrorSourceUrl(null);
  }, []);

  const handlePanelError = useCallback((msg: string | null) => {
    setError(msg);
    setFetchErrorSourceUrl(null);
  }, []);

  const setSelectedKey = useCallback((next: string | null) => {
    const changed = sessionCache.selectedKey !== next;
    sessionCache.selectedKey = next;
    setSelectedKeyState(next);
    if (changed) {
      setConfirmDeleteKey(null);
      setFetchErrorSourceUrl(null);
      setBlacklistUndo(null);
      setChipContextMenu(null);
    }
  }, []);

  const updateDraft = useCallback((key: string, patch: Partial<DraftFields>, fallback: DraftFields) => {
    if (patch.tagsText !== undefined) {
      setTagDraftModified(true);
    }
    setDirtyDrafts((prev) => {
      const current = prev[key] ?? fallback;
      const nextDraft = { ...current, ...patch };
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

  const clearDraft = useCallback((key: string) => {
    setDirtyDrafts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      sessionCache.dirtyDrafts = next;
      return next;
    });
  }, []);

  const runningHostTask = useMemo(
    () => tasks.find(task => task.status === 'running' && task.op !== 'fetch') ?? tasks.find(task => task.status === 'running') ?? null,
    [tasks],
  );
  const busy = busyOp !== null;
  const executionBusy = executing !== null || tasks.some(task => task.status === 'running' && task.op !== 'fetch');
  const frozenManifests = manifests.filter(m => tasks.some(task => task.status === 'running' &&
    (task.targetKey === `manifest:${m.id}` || (task.op === 'reconcile' && ['moving', 'failed', 'indexed'].includes(m.state)))));
  const frozenManifestIds = frozenManifests.map(m => m.id);
  const frozenPerformerNames = frozenManifests.flatMap(m => m.actresses);

  const reloadServerState = useCallback(async () => {
    try {
      const [mRes, tRes, paRes, pqRes, statusRes] = await Promise.all([
        mediaLibrary.listIngestionManifests(),
        mediaLibrary.listIngestionTasks(),
        mediaLibrary.listPerformerAliases(),
        mediaLibrary.listPerformerReviewQueue({ status: 'pending' }),
        mediaLibrary.spikeStatus(),
      ]);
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
        setManifests(mRes.value);
      } else {
        setError(mRes.error.message || t('rpcError'));
        setFetchErrorSourceUrl(null);
      }
      if (paRes.ok) {
        setPerformerAliases(paRes.value);
      }
      if (pqRes.ok) {
        setPendingQueue(pqRes.value);
      }
      if (tRes.ok) {
        setTasks(tRes.value);
        const latest = tRes.value[0];
        if (latest && latest.status !== 'running' && latest.id > sessionCache.lastSeenTaskId) {
          sessionCache.lastSeenTaskId = latest.id;
          if (latest.status === 'succeeded') {
            setMessage(latest.message);
          } else {
            setError(latest.message);
            if (latest.op !== 'fetch') {
              setFetchErrorSourceUrl(null);
            }
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setFetchErrorSourceUrl(null);
    }
  }, [mediaLibrary, t]);

  const runScan = useCallback(
    async (silent: boolean) => {
      if (!silent) {
        setBusyOp('scan');
        setMessage(null);
        clearError();
      }
      try {
        const res = await mediaLibrary.scanStagingFiles();
        if (!res.ok) {
          if (!silent) setError(res.error.message || t('rpcError'));
          return;
        }
        setManifests(res.value.manifests);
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
        if (!silent) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setBusyOp(null);
      }
    },
    [mediaLibrary, t, clearError],
  );

  useEffect(() => {
    void reloadServerState();
    if (sessionCache.hasScannedOnce) {
      void runScan(true);
    }
  }, [reloadServerState, runScan]);

  // Discover tasks started here or in another connection, including before the long RPC returns.
  useEffect(() => {
    const timer = setInterval(() => {
      void reloadServerState();
    }, 1200);
    return () => clearInterval(timer);
  }, [reloadServerState]);

  const entries = useMemo<UnifiedStagingEntry[]>(() => {
    const byManifestId = new Map<number, IngestionManifest>();
    const unindexedByFilename = new Map<string, IngestionManifest>();
    for (const m of manifests) {
      byManifestId.set(m.id, m);
      if (m.state !== 'indexed') {
        const key = m.filename;
        if (!unindexedByFilename.has(key)) {
          unindexedByFilename.set(key, m);
        }
      }
    }

    // Show only files currently present in the temp staging folder (exclude already-moved history).
    // Never assign the same manifest ID to two different same-named files in distinct subfolders.
    const stagedTempPaths = new Set(stagedFiles.map((f) => f.tempPath));
    const claimedManifestIds = new Set<number>();
    const list: UnifiedStagingEntry[] = [];
    for (const file of stagedFiles) {
      let matched: IngestionManifest | null = null;
      if (file.manifestId !== null && !claimedManifestIds.has(file.manifestId)) {
        matched = byManifestId.get(file.manifestId) ?? null;
      }
      if (!matched) {
        matched =
          manifests.find(
            (m) => !claimedManifestIds.has(m.id) && m.tempPath === file.tempPath,
          ) ?? null;
      }
      if (!matched) {
        const byName = unindexedByFilename.get(file.filename);
        if (byName && !claimedManifestIds.has(byName.id) && !stagedTempPaths.has(byName.tempPath)) {
          matched = byName;
        }
      }
      if (matched) {
        claimedManifestIds.add(matched.id);
      }
      list.push({
        key: matched ? `m:${matched.id}` : `f:${file.tempPath}`,
        filename: file.filename,
        relativePath: file.relativePath,
        tempPath: file.tempPath,
        targetRelativePath: matched?.targetRelativePath ?? file.targetRelativePath,
        catalogNumber: matched?.catalogNumber ?? file.catalogNumber,
        fileSize: file.fileSize,
        manifest: matched,
      });
    }
    for (const m of frozenManifests) {
      if (!list.some(entry => entry.manifest?.id === m.id)) list.push({
        key: `m:${m.id}`, filename: m.filename, relativePath: m.filename,
        tempPath: m.tempPath, targetRelativePath: m.targetRelativePath,
        catalogNumber: m.catalogNumber, fileSize: m.fileSize, manifest: m,
      });
    }
    return list;
  }, [stagedFiles, manifests, tasks]);

  const selected = useMemo(() => {
    if (!selectedKey) return null;
    const exact = entries.find((e) => e.key === selectedKey);
    if (exact) return exact;
    if (selectedKey.startsWith('f:')) {
      const targetTemp = selectedKey.slice(2);
      const byTemp = entries.find((e) => e.tempPath === targetTemp);
      if (byTemp) return byTemp;
      const baseName = targetTemp.split(/[\\/]/).pop() ?? '';
      if (baseName) {
        return entries.find((e) => e.filename === baseName) ?? null;
      }
    }
    return null;
  }, [entries, selectedKey]);
  const selectedManifestId = selected?.manifest?.id ?? null;
  const selectedEntryKey = selected?.key ?? null;

  // Smoothly migrate selection and any unsubmitted draft when a staged file gains a manifest ID
  // (e.g., after Fetch completes while the user switched away from the panel).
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

  const reloadSelectedPreview = useCallback(async () => {
    const tracker = performerPreviewTrackerRef.current!;
    if (selectedManifestId === null) {
      tracker.invalidate();
      setPerformerPreview(null);
      return;
    }
    const seq = tracker.next();
    try {
      const res = await mediaLibrary.previewManifestPerformers({ manifestId: selectedManifestId });
      if (!tracker.isCurrent(seq)) return;
      if (res.ok) {
        setPerformerPreview(res.value);
      }
    } catch {
      // Ignore transient preview error; commit still enforces server-side gate.
    }
  }, [mediaLibrary, selectedManifestId]);

  useEffect(() => {
    void reloadSelectedPreview();
  }, [reloadSelectedPreview, manifests, performerAliases, pendingQueue]);

  const serverFallback: DraftFields = useMemo(() => {
    const manifestTags = selected?.manifest?.tags ?? [];
    const orderedTags = resolveDraftTagPills(
      manifestTags.map((tag) => tag.name),
      {
        manifestTags,
        performerPreview,
        selectedManifestId,
      },
    ).map((entry) => entry.tagName);
    return {
      title: selected?.manifest?.title ?? '',
      mediaDate: selected?.manifest?.mediaDate ?? '',
      tagsText: orderedTags.join(', '),
    };
  }, [selected, performerPreview, selectedManifestId]);
  const selectedFrozen = Boolean(selected && (executing?.key === selected.key ||
    (selected.manifest && frozenManifestIds.includes(selected.manifest.id))));
  const activeDraft = selected
    ? dirtyDrafts[selected.key] ?? (selectedKey ? dirtyDrafts[selectedKey] : undefined) ?? serverFallback
    : serverFallback;

  const draftTagList = useMemo(
    () => parseDraftTagNames(activeDraft.tagsText),
    [activeDraft.tagsText],
  );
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

  const resetTagPreviewCaches = useCallback(
    (scheduleRefresh = false, modified = false) => {
      resetLiveTagPreview(scheduleRefresh);
      setPickedTagEntries([]);
      setTagDraftModified(modified);
    },
    [resetLiveTagPreview],
  );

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

  const removeDraftTag = useCallback(
    (indexToRemove: number) => {
      if (!selected) return;
      const removedName = draftTagList[indexToRemove];
      const nextList = draftTagList.filter((_, i) => i !== indexToRemove);
      if (removedName !== undefined) {
        const removedNorm = normalizeTagName(removedName);
        if (!nextList.some((item) => normalizeTagName(item) === removedNorm)) {
          setPickedTagEntries((prev) => removeTagPreviewEntriesByName(prev, removedName));
        }
      }
      updateDraft(selected.key, { tagsText: nextList.join(', ') }, serverFallback);
    },
    [draftTagList, selected, serverFallback, updateDraft],
  );

  const appendDraftTag = useCallback(
    (rawTagName: string) => {
      const trimmed = rawTagName.trim();
      if (!trimmed || !selected) return;
      const norm = normalizeTagName(trimmed);
      const alreadyPresent = draftTagList.some((existing) => normalizeTagName(existing) === norm);
      if (!alreadyPresent) {
        const nextList = [...draftTagList, trimmed];
        updateDraft(selected.key, { tagsText: nextList.join(', ') }, serverFallback);
      }
      setTagPickerQuery('');
    },
    [draftTagList, selected, serverFallback, updateDraft],
  );

  const selectPickerTag = useCallback(
    (tag: TagSummary) => {
      const trimmed = tag.name.trim();
      if (!trimmed || !selected) return;
      const norm = normalizeTagName(trimmed);
      const alreadyPresent = draftTagList.some((existing) => normalizeTagName(existing) === norm);
      const pickedEntry = toPickedTagPreviewEntry(tag);
      setTagDraftModified(true);
      if (pickedEntry) {
        setPickedTagEntries((prev) => upsertTagPreviewEntry(prev, pickedEntry));
        dropLiveTagPreviewEntry(trimmed);
      }
      if (!alreadyPresent) {
        const nextList = [...draftTagList, trimmed];
        updateDraft(selected.key, { tagsText: nextList.join(', ') }, serverFallback);
      } else if (pickedEntry) {
        resetLiveTagPreview(true);
      }
      setTagPickerQuery('');
    },
    [draftTagList, selected, serverFallback, updateDraft, dropLiveTagPreviewEntry, resetLiveTagPreview],
  );

  const activeDraftTagIds = useMemo(() => {
    const ids = new Set<number>();
    for (const pill of sortedTagPills) {
      if (pill.matchedTagId !== null) ids.add(pill.matchedTagId);
    }
    return ids;
  }, [sortedTagPills]);

  const activeDraftTagNamesNormalized = useMemo(() => {
    const names = new Set<string>();
    for (const raw of draftTagList) {
      const norm = normalizeTagName(raw);
      if (norm) names.add(norm);
    }
    for (const pill of sortedTagPills) {
      if (pill.matchedTagName) {
        const norm = normalizeTagName(pill.matchedTagName);
        if (norm) names.add(norm);
      }
    }
    return names;
  }, [draftTagList, sortedTagPills]);

  const unpickPickerTag = useCallback(
    (tag: TagSummary) => {
      if (!selected) return;
      const targetNorm = normalizeTagName(tag.name);
      const pillByIdx = new Map(sortedTagPills.map((pill) => [pill.idx, pill]));
      const removedNames: string[] = [];
      const nextList = draftTagList.filter((raw, idx) => {
        const pill = pillByIdx.get(idx);
        const matches =
          normalizeTagName(raw) === targetNorm ||
          pill?.matchedTagId === tag.id ||
          (pill?.matchedTagName ? normalizeTagName(pill.matchedTagName) === targetNorm : false);
        if (matches) {
          removedNames.push(raw);
          return false;
        }
        return true;
      });
      if (removedNames.length === 0) return;
      setPickedTagEntries((prev) =>
        removedNames.reduce((acc, name) => removeTagPreviewEntriesByName(acc, name), prev),
      );
      updateDraft(selected.key, { tagsText: nextList.join(', ') }, serverFallback);
    },
    [draftTagList, selected, serverFallback, sortedTagPills, updateDraft],
  );

  useLayoutEffect(() => {
    const menu = chipContextMenuRef.current;
    if (!chipContextMenu || !menu) return;
    const rect = menu.getBoundingClientRect();
    const x = Math.max(8, Math.min(chipContextMenu.x, window.innerWidth - rect.width - 8));
    const y = Math.max(8, Math.min(chipContextMenu.y, window.innerHeight - rect.height - 8));
    if (x !== chipContextMenu.x || y !== chipContextMenu.y) {
      setChipContextMenu({ ...chipContextMenu, x, y });
    }
  }, [chipContextMenu]);

  useEffect(() => {
    if (!chipContextMenu) return;
    const handlePointerDown = (ev: PointerEvent) => {
      if (chipContextMenuRef.current?.contains(ev.target as Node | null)) return;
      setChipContextMenu(null);
    };
    const dismiss = () => setChipContextMenu(null);
    const handleKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === 'Escape') setChipContextMenu(null);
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
  }, [chipContextMenu]);

  const canBlacklistTags = typeof mediaLibrary.addTagBlacklistEntries === 'function';
  const hasNewDraftTags = useMemo(
    () => sortedTagPills.some((pill) => pill.matchedVia === 'new'),
    [sortedTagPills],
  );

  const handleClearNewDraftTags = useCallback(() => {
    if (!selected) return;
    const newIndices = new Set(
      sortedTagPills.filter((pill) => pill.matchedVia === 'new').map((pill) => pill.idx),
    );
    if (newIndices.size === 0) return;
    const removedNames: string[] = [];
    const nextList = draftTagList.filter((name, idx) => {
      if (newIndices.has(idx)) {
        removedNames.push(name);
        return false;
      }
      return true;
    });
    setPickedTagEntries((prev) =>
      removedNames.reduce((acc, name) => removeTagPreviewEntriesByName(acc, name), prev),
    );
    updateDraft(selected.key, { tagsText: nextList.join(', ') }, serverFallback);
  }, [draftTagList, selected, serverFallback, sortedTagPills, updateDraft]);

  const handleClearAllDraftTags = useCallback(() => {
    if (!selected) return;
    setPickedTagEntries([]);
    updateDraft(selected.key, { tagsText: '' }, serverFallback);
  }, [selected, serverFallback, updateDraft]);

  const handleBlacklistDraftTag = useCallback(
    async (tagName: string) => {
      if (!selected || !mediaLibrary.addTagBlacklistEntries || selectedFrozen || degraded) {
        return;
      }
      setChipContextMenu(null);
      clearError();
      const norm = normalizeTagName(tagName);
      const pickedEntry =
        pickedTagEntries.find((entry) => normalizeTagName(entry.rawName) === norm) ?? null;
      try {
        const res = await mediaLibrary.addTagBlacklistEntries({ names: [tagName] });
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
          return;
        }
        if (!res.value.ok) {
          setError(res.value.message);
          return;
        }
        const removedNames: string[] = [];
        const nextList = draftTagList.filter((raw) => {
          if (normalizeTagName(raw) === norm) {
            removedNames.push(raw);
            return false;
          }
          return true;
        });
        setPickedTagEntries((prev) =>
          removedNames.reduce((acc, name) => removeTagPreviewEntriesByName(acc, name), prev),
        );
        updateDraft(selected.key, { tagsText: nextList.join(', ') }, serverFallback);
        setBlacklistUndo({
          key: selected.key,
          tagName,
          pickedEntry,
          addedToBlacklist: res.value.addedCount > 0,
        });
        onBlacklistChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [
      selected,
      mediaLibrary,
      selectedFrozen,
      degraded,
      clearError,
      pickedTagEntries,
      draftTagList,
      updateDraft,
      serverFallback,
      t,
      onBlacklistChanged,
    ],
  );

  const handleUndoBlacklist = useCallback(async () => {
    if (!blacklistUndo || !selected || blacklistUndo.key !== selected.key) return;
    const undo = blacklistUndo;
    clearError();
    try {
      if (undo.addedToBlacklist && typeof mediaLibrary.removeTagBlacklistEntry === 'function') {
        const res = await mediaLibrary.removeTagBlacklistEntry({ rawName: undo.tagName });
        if (!res.ok) {
          setError(res.error.message || t('rpcError'));
          return;
        }
        if (!res.value.ok) {
          setError(res.value.message);
          return;
        }
        onBlacklistChanged?.();
      }
      const norm = normalizeTagName(undo.tagName);
      if (!draftTagList.some((name) => normalizeTagName(name) === norm)) {
        const nextList = [...draftTagList, undo.tagName];
        if (undo.pickedEntry) {
          setPickedTagEntries((prev) => upsertTagPreviewEntry(prev, undo.pickedEntry!));
        }
        updateDraft(selected.key, { tagsText: nextList.join(', ') }, serverFallback);
      }
      setBlacklistUndo(null);
      setMessage(t('blacklistUndoneMsg'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [
    blacklistUndo,
    selected,
    clearError,
    mediaLibrary,
    t,
    onBlacklistChanged,
    draftTagList,
    updateDraft,
    serverFallback,
  ]);

  const handlePerformerChanged = useCallback(
    (msg: string) => {
      clearError();
      setMessage(msg);
      void reloadServerState().then(() => reloadSelectedPreview());
    },
    [clearError, reloadSelectedPreview, reloadServerState],
  );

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
    setExecuting({ op: 'reconcile', key: null });
    setMessage(null);
    clearError();
    try {
      const res = await mediaLibrary.reconcileIngestion();
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      setManifests(res.value.manifests);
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
      setError(err instanceof Error ? err.message : String(err));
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
      if (!res.ok) {
        setError(res.error.message || t('rpcError'));
        return;
      }
      if (res.value.ok) {
        setMessage(`Opened ${entry.filename}`);
      } else {
        setError(`[${res.value.code}] ${res.value.message}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
      setPerformerPreview(null);
      if (res.value.ok) {
        setMessage(`Fetched from ${res.value.provider}: ${res.value.title ?? ''}`);
      } else {
        setError(`[${res.value.category}] ${res.value.reason}`);
        setFetchErrorSourceUrl(
          isSafeHttpUrl(res.value.sourceUrl) ? res.value.sourceUrl.trim() : null,
        );
      }
      await reloadServerState();
      resetLiveTagPreview(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyOp(null);
    }
  };

  const approveEntry = async (entry: UnifiedStagingEntry): Promise<IngestionManifest | null> => {
    const result = await mediaLibrary.reviewIngestion({
      manifestId: entry.manifest?.id, relativePath: entry.manifest ? undefined : entry.relativePath,
      decision: 'approved', title: activeDraft.title, mediaDate: activeDraft.mediaDate,
      newTagNames: activeDraft.tagsText.split(',').map(s => s.trim()).filter(Boolean),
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
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusyOp(null); }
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
      setError(err instanceof Error ? err.message : String(err));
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
      setError(err instanceof Error ? err.message : String(err));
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

  return (
    <section data-testid="ingestion-panel" className={css.panel}>
      <div className={css.rowBetween}>
        <strong className={css.sectionTitle}>{t('ingestionHeading')}</strong>
        <div className={css.row}>
          <button
            type="button"
            data-testid="performer-drawer-btn"
            onClick={togglePerformerDrawer}
            className={cx(
              css.btn,
              (pendingQueue.length > 0 || remediationCount > 0) && css.btnWarnBorder,
            )}
          >
            {t('performerDrawerBtn')} ({pendingQueue.length}
            {remediationCount > 0 ? ` / ⚠${remediationCount}` : ''})
          </button>
          <button
            type="button"
            data-testid="ingestion-scan-btn"
            disabled={busy || degraded}
            onClick={() => void runScan(false)}
            className={css.btn}
          >
            {busyOp === 'scan' ? t('ingestionScanningBtn') : t('ingestionScanBtn')}
          </button>
          <button
            type="button"
            data-testid="ingestion-reconcile-btn"
            disabled={busy || executionBusy || degraded}
            onClick={() => void handleReconcile()}
            className={css.btn}
          >
            {executing?.op === 'reconcile' ? t('ingestionReconcilingBtn') : t('ingestionReconcileBtn')}
          </button>
        </div>
      </div>

      {showPerformerDrawer ? (
        <PerformerDrawer
          t={t}
          mediaLibrary={mediaLibrary}
          aliases={performerAliases}
          pendingQueue={pendingQueue}
          disabled={busy || degraded}
          frozenManifestIds={frozenManifestIds}
          frozenPerformerNames={frozenPerformerNames}
          onChanged={handlePerformerChanged}
          onError={handlePanelError}
        />
      ) : null}

      {busyBannerText ? (
        <div role="status" data-testid="ingestion-busy" className={cx(css.banner, css.bannerInfo)}>
          {busyBannerText}
        </div>
      ) : null}

      {runningHostTask?.waitingWarning ? (
        <div role="status" data-testid="ingestion-waiting-warning" className={cx(css.banner, css.bannerWarn)}>
          {t('ingestionWaitingWarning')}
        </div>
      ) : null}

      {message ? (
        <div role="status" data-testid="ingestion-message" className={css.banner}>
          {message}
        </div>
      ) : null}
      {error ? (
        <div role="alert" data-testid="ingestion-error" className={cx(css.banner, css.bannerDanger, css.stackSm)}>
          <div>{error}</div>
          {isSafeHttpUrl(fetchErrorSourceUrl) ? (
            <div>
              <a
                href={fetchErrorSourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="ingestion-error-source-link"
                className={css.backfillSourceLink}
              >
                {fetchErrorSourceUrl}
              </a>
            </div>
          ) : null}
        </div>
      ) : null}

      {entries.length === 0 ? (
        <div data-testid="ingestion-empty" className={css.emptyBox}>
          {t('ingestionEmpty')}
        </div>
      ) : (
        <div data-testid="ingestion-workbench" className={css.ingestionWorkbench}>
          {/* Left Master Column: Staged File & Manifest Queue */}
          <div className={css.ingestionMasterCol}>
            <div className={css.rowBetween}>
              <span className={css.fieldLabel}>
                {t('ingestionQueueListHeading')} ({entries.length})
              </span>
            </div>
            <ul data-testid="ingestion-manifest-list" className={css.ingestionQueueList}>
              {entries.map((entry) => (
                <li key={entry.key}>
                  <button
                    type="button"
                    data-testid={entry.manifest ? `ingestion-row-${entry.manifest.id}` : `ingestion-file-${entry.filename}`}
                    onClick={() => setSelectedKey(entry.key)}
                    className={cx(css.listRowBtn, entry.key === selected?.key && css.listRowBtnSelected)}
                  >
                    <div>
                      <strong>{entry.filename}</strong>
                    </div>
                    <div className={css.ingestionQueueMeta}>
                      <code>{entry.manifest?.state ?? 'temp'}</code>
                      {entry.manifest ? (
                        <span>
                          / <code>{entry.manifest.reviewDecision}</code>
                        </span>
                      ) : null}
                      {entry.catalogNumber ? <span>· {entry.catalogNumber}</span> : null}
                      <span>· {Math.round(entry.fileSize / (1024 * 1024))} MB</span>
                      {entry.manifest?.indexedMediaId !== null && entry.manifest?.indexedMediaId !== undefined ? (
                        <span>· media #{entry.manifest.indexedMediaId}</span>
                      ) : null}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </div>

          {/* Right Detail Column: Selected File Metadata, Performer Review, TagPicker & Sticky Actions */}
          {selected ? (
            <div data-testid="ingestion-detail" className={css.ingestionDetailCard}>
              <div className={css.ingestionDetailBody}>
                <div className={css.rowBetween}>
                  <div>
                    <strong>{t('ingestionTargetLabel')}:</strong>{' '}
                    <code data-testid="ingestion-target-preview">
                      {selected.manifest &&
                      (selected.manifest.state === 'moving' ||
                        selected.manifest.state === 'failed' ||
                        selected.manifest.state === 'indexed')
                        ? selected.targetRelativePath
                        : (() => {
                            const cleanSubdir = targetSubdir.trim();
                            if (!autoDateSubdir) {
                              const r = joinRelativePath(cleanSubdir, selected.filename);
                              return r.ok ? r.path : selected.targetRelativePath;
                            }
                            const parsed = parseIsoYearMonth(activeDraft.mediaDate);
                            const now = new Date();
                            const yyyyMm = parsed
                              ? `${parsed.year}/${parsed.month}`
                              : `${String(now.getFullYear()).padStart(4, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}`;
                            const r = joinRelativePath(cleanSubdir, yyyyMm, selected.filename);
                            return r.ok ? r.path : selected.targetRelativePath;
                          })()}
                    </code>
                  </div>
                  {selected.manifest?.metadataSource?.trim() ? (
                    isSafeHttpUrl(selected.manifest.metadataSource) ? (
                      <a
                        href={selected.manifest.metadataSource.trim()}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="ingestion-source-link"
                        className={css.backfillSourceLink}
                      >
                        {t('ingestionSourceLink')}
                      </a>
                    ) : (
                      <span data-testid="ingestion-source-text" className={css.mutedSm}>
                        ({selected.manifest.metadataSource})
                      </span>
                    )
                  ) : null}
                </div>

                <div className={css.ingestionMetaGrid}>
                  <label className={css.stackSm}>
                    <span className={css.fieldLabel}>{t('ingestionTitleLabel')}</span>
                    <input
                      type="text"
                      data-testid="ingestion-title-input"
                      disabled={selectedFrozen || degraded}
                      value={activeDraft.title}
                      onChange={(e) => updateDraft(selected.key, { title: e.target.value }, serverFallback)}
                      className={css.control}
                    />
                  </label>
                  <label className={css.stackSm}>
                    <span className={css.fieldLabel}>{t('ingestionDateLabel')}</span>
                    <input
                      type="text"
                      data-testid="ingestion-date-input"
                      disabled={selectedFrozen || degraded}
                      placeholder="YYYY-MM-DD"
                      value={activeDraft.mediaDate}
                      onChange={(e) => updateDraft(selected.key, { mediaDate: e.target.value }, serverFallback)}
                      className={css.control}
                    />
                  </label>
                </div>

                {activePerformerPreview ? (
                  <PerformerInlineCard
                    t={t}
                    preview={activePerformerPreview}
                    mediaLibrary={mediaLibrary}
                    disabled={busy || selectedFrozen || degraded || selected.manifest?.state === 'indexed'}
                    onChanged={handlePerformerChanged}
                    onError={handlePanelError}
                  />
                ) : null}

                <div className={css.stackSm}>
                  <div className={css.rowBetween}>
                    <span className={css.fieldLabel}>{t('ingestionTagsLabel')}</span>
                    {selected.manifest?.state !== 'indexed' && draftTagList.length > 0 ? (
                      <div className={css.rowTight}>
                        {hasNewDraftTags ? (
                          <button
                            type="button"
                            data-testid="ingestion-clear-new-tags-btn"
                            disabled={selectedFrozen || degraded}
                            onClick={handleClearNewDraftTags}
                            className={cx(css.btn, css.btnSm)}
                          >
                            {t('batchClearNewTagsBtn')}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          data-testid="ingestion-clear-all-tags-btn"
                          disabled={selectedFrozen || degraded}
                          onClick={handleClearAllDraftTags}
                          className={cx(css.btn, css.btnSm)}
                        >
                          {t('batchClearAllTagsBtn')}
                        </button>
                      </div>
                    ) : null}
                  </div>
                  {blacklistUndo && blacklistUndo.key === selected.key ? (
                    <div
                      role="status"
                      data-testid="ingestion-blacklist-undo-bar"
                      className={cx(css.banner, css.bannerWarn, css.blacklistUndoBar)}
                    >
                      <span>
                        {t('blacklistUndoBannerPrefix')} <strong>{blacklistUndo.tagName}</strong>
                      </span>
                      <button
                        type="button"
                        data-testid="ingestion-blacklist-undo-btn"
                        disabled={selectedFrozen || degraded}
                        onClick={() => void handleUndoBlacklist()}
                        className={cx(css.btn, css.btnSm)}
                      >
                        {t('blacklistUndoBtn')}
                      </button>
                    </div>
                  ) : null}
                  {sortedTagPills.length > 0 ? (
                    <div data-testid="ingestion-tag-preview" className={css.rowTight}>
                      {sortedTagPills.map(({ tagName, idx, matchedVia, matchedTagName, kind }) => {
                        const kindBadge = getTagKindBadgeMeta(kind, t);
                        const badgeText =
                          matchedVia === 'name'
                            ? t('tagPreviewExisting')
                            : matchedVia === 'alias'
                              ? `${t('tagPreviewAlias')}→${matchedTagName ?? ''}`
                              : matchedVia === 'new'
                                ? `+ ${t('tagPreviewNew')}`
                                : matchedVia === 'unavailable'
                                  ? t('tagPreviewUnavailable')
                                  : t('tagPreviewPending');
                        const pillToneClass =
                          matchedVia === 'name' || matchedVia === 'alias'
                            ? (getTagSemanticChipClass({ kind }) ?? css.pillChipSuccess)
                            : matchedVia === 'new'
                              ? css.pillChipWarnDashed
                              : undefined;
                        return (
                          <span
                            key={`${tagName}-${idx}`}
                            data-tag-name={tagName}
                            data-match-state={matchedVia}
                            onContextMenu={(ev) => {
                              if (selectedFrozen || degraded || selected.manifest?.state === 'indexed') return;
                              ev.preventDefault();
                              ev.stopPropagation();
                              setChipContextMenu({ tagName, idx, x: ev.clientX, y: ev.clientY });
                            }}
                            className={cx(
                              css.pillChip,
                              css.pillChipStatic,
                              pillToneClass,
                            )}
                          >
                            <span>{tagName}</span>
                            {kindBadge ? (
                              <span className={cx(css.kindBadge, kindBadge.className)}>
                                {kindBadge.label}
                              </span>
                            ) : null}
                            <span className={css.mutedSm}>({badgeText})</span>
                            {selected.manifest?.state !== 'indexed' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={selectedFrozen || degraded}
                                  aria-label={`Remove ${tagName}`}
                                  onClick={() => removeDraftTag(idx)}
                                  className={css.chipRemoveBtn}
                                >
                                  ×
                                </button>
                                {canBlacklistTags ? (
                                  <button
                                    type="button"
                                    data-testid={`ingestion-blacklist-tag-${idx}`}
                                    disabled={selectedFrozen || degraded}
                                    title={t('blacklistQuickActionTitle')}
                                    aria-label={`${t('blacklistQuickActionAriaPrefix')} ${tagName}`}
                                    onClick={() => void handleBlacklistDraftTag(tagName)}
                                    className={cx(css.chipRemoveBtn, css.chipBlacklistBtn)}
                                  >
                                    ⊘
                                  </button>
                                ) : null}
                              </>
                            ) : null}
                          </span>
                        );
                      })}
                    </div>
                  ) : null}

                  <TagQuickBrowser
                    t={t}
                    mediaLibrary={mediaLibrary}
                    topGroups={topGroups}
                    refreshToken={refreshToken}
                    activeTagIds={activeDraftTagIds}
                    activeTagNamesNormalized={activeDraftTagNamesNormalized}
                    selectedTagId={null}
                    onPickTag={selectPickerTag}
                    onUnpickTag={unpickPickerTag}
                    query={tagPickerQuery}
                    onQueryChange={setTagPickerQuery}
                    onCreateTag={(name) => appendDraftTag(name)}
                    placeholder={t('ingestionTagPickerPlaceholder')}
                    noMatchText={t('batchNoMatch')}
                    disabled={selectedFrozen || degraded || selected.manifest?.state === 'indexed'}
                    testIdPrefix="ingestion-tag-browser"
                    inputTestId="ingestion-tag-picker-input"
                    dropdownTestId="ingestion-tag-picker-dropdown"
                    optionTestIdPrefix="ingestion-tag-picker-option-"
                    createOptionTestId="ingestion-tag-picker-create"
                  />

                  <input
                    type="text"
                    data-testid="ingestion-tags-input"
                    disabled={selectedFrozen || degraded}
                    value={activeDraft.tagsText}
                    onChange={(e) => updateDraft(selected.key, { tagsText: e.target.value }, serverFallback)}
                    className={css.control}
                  />
                </div>

                {commitBlockedByPerformer ? (
                  <div role="status" data-testid="performer-commit-gate" className={cx(css.banner, css.bannerWarn)}>
                    ⚠ {t('performerCommitGateHint')}
                  </div>
                ) : null}

                {confirmDeleteKey === selected.relativePath && selected.manifest?.state !== 'indexed' ? (
                  <div role="alert" data-testid="ingestion-delete-confirm-bar" className={cx(css.banner, css.bannerDanger)}>
                    <div>
                      <strong>{selected.filename}</strong> ({formatFileSize(selected.fileSize)}) — {t('ingestionDeleteConfirmPrompt')}
                    </div>
                    <div className={css.rowTight}>
                      <button
                        type="button"
                        data-testid="ingestion-delete-confirm-btn"
                        disabled={busy || executionBusy || selectedFrozen || degraded}
                        onClick={() => void handleDeleteStagingFile(selected)}
                        className={css.btn}
                      >
                        {busyOp === 'delete' ? t('ingestionDeletingBtn') : t('ingestionDeleteConfirmBtn')}
                      </button>
                      <button
                        type="button"
                        data-testid="ingestion-delete-cancel-btn"
                        disabled={busy}
                        onClick={() => setConfirmDeleteKey(null)}
                        className={css.btn}
                      >
                        {t('ingestionDeleteCancelBtn')}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className={css.ingestionDetailFooter}>
                <div className={css.rowTight}>
                  <button
                    type="button"
                    data-testid="ingestion-play-btn"
                    disabled={busy || selectedFrozen}
                    onClick={() => void handlePlay(selected)}
                    className={css.btn}
                  >
                    {busyOp === 'play' ? t('ingestionPlayingBtn') : t('ingestionPlayBtn')}
                  </button>
                  <button
                    type="button"
                    data-testid="ingestion-fetch-btn"
                    disabled={busy || selectedFrozen || degraded || selected.manifest?.state === 'indexed'}
                    onClick={() => void handleFetch(selected)}
                    className={css.btn}
                  >
                    {busyOp === 'fetch' ? t('ingestionFetchingBtn') : t('ingestionFetchBtn')}
                  </button>
                  {selected.manifest?.state !== 'indexed' ? (
                    <button
                      type="button"
                      data-testid="ingestion-delete-btn"
                      disabled={busy || executionBusy || selectedFrozen || degraded}
                      onClick={() => setConfirmDeleteKey(selected.relativePath)}
                      className={css.btn}
                    >
                      {t('ingestionDeleteBtn')}
                    </button>
                  ) : null}
                </div>
                <div className={css.rowTight}>
                  <button
                    type="button"
                    data-testid="ingestion-approve-btn"
                    disabled={busy || selectedFrozen || degraded || selected.manifest?.state === 'indexed'}
                    onClick={() => void handleApprove(selected)}
                    className={css.btn}
                  >
                    {t('ingestionApproveBtn')}
                  </button>
                  <button
                    type="button"
                    data-testid="ingestion-commit-btn"
                    disabled={busy || executionBusy || selectedFrozen || degraded || commitBlockedByPerformer || selected.manifest?.state === 'indexed'}
                    onClick={() => void handleMoveAndIndex(selected)}
                    className={cx(css.btn, css.btnPrimary)}
                  >
                    {executing?.op === 'commit' ? t('ingestionCommittingBtn') : t('ingestionCommitBtn')}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div data-testid="ingestion-no-selection" className={css.emptyBox}>
              {t('ingestionSelectPrompt')}
            </div>
          )}
        </div>
      )}

      {chipContextMenu ? (
        <div
          ref={chipContextMenuRef}
          role="menu"
          data-testid="ingestion-tag-context-menu"
          style={{ left: chipContextMenu.x, top: chipContextMenu.y }}
          className={css.contextMenu}
        >
          <div className={css.contextMenuHead}>{chipContextMenu.tagName}</div>
          <button
            type="button"
            role="menuitem"
            data-testid="ingestion-ctx-remove-tag"
            disabled={selectedFrozen || degraded}
            onClick={() => {
              const targetIdx = chipContextMenu.idx;
              setChipContextMenu(null);
              removeDraftTag(targetIdx);
            }}
            className={css.contextMenuItem}
          >
            {t('tagChipContextMenuRemove')}
          </button>
          {canBlacklistTags ? (
            <button
              type="button"
              role="menuitem"
              data-testid="ingestion-ctx-blacklist-tag"
              disabled={selectedFrozen || degraded}
              onClick={() => void handleBlacklistDraftTag(chipContextMenu.tagName)}
              className={cx(css.contextMenuItem, css.contextMenuItemDanger)}
            >
              {t('tagChipContextMenuBlacklist')}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
