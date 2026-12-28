// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IngestionPanel } from '../../src/client/IngestionPanel.tsx';
import {
  buildPerformerPreviewKey,
  shouldPollIngestionServer,
} from '../../src/client/ingestion-model.ts';
import type { MediaLibraryKey } from '../../src/client/locales.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';
import type {
  IngestionManifest,
  IngestionTask,
  ManifestPerformerPreview,
  PerformerAliasRecord,
  PerformerReviewItem,
  StagingFileItem,
} from '../../src/types.ts';

const t = (key: MediaLibraryKey) => key;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeManifest(overrides: Partial<IngestionManifest> = {}): IngestionManifest {
  return {
    id: 101,
    filename: 'clip.mp4',
    sourceId: 'staging:clip.mp4:1024',
    tempPath: '/staging/clip.mp4',
    targetRootId: 'nas-main',
    targetRelativePath: 'ingested/2026/01/clip.mp4',
    title: 'Sample',
    catalogNumber: 'ABP-101',
    mediaDate: '2026-01-15',
    actresses: ['Alice'],
    tags: [{ name: 'Alpha', tagId: 1 }],
    metadataSource: null,
    checksumSha256: '',
    fileSize: 1024,
    state: 'planned',
    reviewDecision: 'pending',
    lastError: null,
    indexedMediaId: null,
    createdAt: '2026-01-15T00:00:00.000Z',
    updatedAt: '2026-01-15T00:00:00.000Z',
    ...overrides,
  };
}

function makeStagedFile(manifest: IngestionManifest): StagingFileItem {
  return {
    filename: manifest.filename,
    relativePath: manifest.filename,
    tempPath: manifest.tempPath,
    targetRelativePath: manifest.targetRelativePath,
    fileSize: manifest.fileSize,
    mtimeIso: '2026-01-15T00:00:00.000Z',
    catalogNumber: manifest.catalogNumber,
    manifestId: manifest.id,
    state: manifest.state,
    reviewDecision: manifest.reviewDecision,
  };
}

function makeRunningTask(overrides: Partial<IngestionTask> = {}): IngestionTask {
  return {
    id: 55,
    op: 'commit',
    status: 'running',
    phase: 'rename',
    targetKey: 'manifest:101',
    message: 'Renaming file...',
    waitingWarning: false,
    startedAt: '2026-01-15T00:00:00.000Z',
    phaseStartedAt: '2026-01-15T00:00:00.000Z',
    finishedAt: null,
    ...overrides,
  };
}

function makePendingItem(overrides: Partial<PerformerReviewItem> = {}): PerformerReviewItem {
  return {
    id: 1,
    manifestId: 101,
    manifestFilename: 'clip.mp4',
    mediaId: null,
    rawName: 'Alice',
    normalizedName: 'alice',
    reason: 'unknown',
    candidateTags: [],
    status: 'pending',
    resolutionMode: null,
    resolvedTagId: null,
    resolvedTagName: null,
    createdAt: '2026-01-15T00:00:00.000Z',
    updatedAt: '2026-01-15T00:00:00.000Z',
    ...overrides,
  };
}

function makePreview(manifestId: number, pendingReview: readonly PerformerReviewItem[] = []): ManifestPerformerPreview {
  return {
    manifestId,
    canCommit: pendingReview.length === 0,
    autoMatched: [],
    humanResolved: [],
    skipped: [],
    skippedEntries: [],
    pendingReview,
    normalTags: [],
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createMockNamespace(options: {
  readonly manifests?: () => readonly IngestionManifest[];
  readonly tasks?: () => readonly IngestionTask[];
  readonly aliases?: () => readonly PerformerAliasRecord[];
  readonly pendingQueue?: () => readonly PerformerReviewItem[];
  readonly stagedFiles?: () => readonly StagingFileItem[];
} = {}) {
  const getManifests = options.manifests ?? (() => []);
  const getTasks = options.tasks ?? (() => []);
  const getAliases = options.aliases ?? (() => []);
  const getPending = options.pendingQueue ?? (() => []);
  const getFiles = options.stagedFiles ?? (() => []);

  const listIngestionManifests = vi.fn(async (): Promise<{ ok: true; value: IngestionManifest[] }> => ({
    ok: true as const,
    value: getManifests().map((m) => ({ ...m, tags: [...m.tags], actresses: [...m.actresses] })),
  }));
  const listIngestionTasks = vi.fn(async () => ({
    ok: true as const,
    value: getTasks().map((task) => ({ ...task })),
  }));
  const listPerformerAliases = vi.fn(async () => ({
    ok: true as const,
    value: getAliases().map((a) => ({ ...a })),
  }));
  const listPerformerReviewQueue = vi.fn(async () => ({
    ok: true as const,
    value: getPending().map((q) => ({ ...q })),
  }));
  const spikeStatus = vi.fn(async () => ({
    ok: true as const,
    value: {
      platform: 'win32',
      nodeVersion: 'v22.0.0',
      nodeSqliteAvailable: true,
      localDataDir: '/tmp/dsh',
      localDatabasePath: '/tmp/dsh/library.sqlite3',
      spikeOverridePath: '/tmp/dsh/m1-spike.json',
      activeUncRoot: '\\\\NAS\\Share',
      ingestionTargetSubdir: 'ingested',
      ingestionAutoDateSubdir: true,
      roots: [{ rootId: 'nas-main', label: 'NAS', canonicalUncRoot: '\\\\NAS\\Share', enabled: true }],
      items: [],
    },
  }));
  const previewManifestPerformers = vi.fn(async (input: { manifestId: number }) => ({
    ok: true as const,
    value: makePreview(input.manifestId),
  }));
  const scanStagingFiles = vi.fn(async () => ({
    ok: true as const,
    value: {
      ok: true,
      stagingDir: '/staging',
      targetRootId: 'nas-main',
      targetSubdir: 'ingested',
      autoDateSubdir: true,
      elapsedMs: 1,
      files: getFiles(),
      manifests: getManifests(),
    },
  }));
  const previewTagNames = vi.fn(async () => ({ ok: true as const, value: [] }));
  const reconcileIngestion = vi.fn(async () => ({
    ok: true as const,
    value: {
      ok: true,
      reconciledCount: 0,
      copiedNotDeletedFixed: 0,
      movedNotIndexedFixed: 0,
      indexedButMissingMarked: 0,
      errors: [] as string[],
      manifests: getManifests(),
    },
  }));
  const listTags = vi.fn(async () => ({
    ok: true as const,
    value: { tags: [], total: 0, ambiguousAliases: [] },
  }));

  const mediaLibrary = {
    listIngestionManifests,
    listIngestionTasks,
    listPerformerAliases,
    listPerformerReviewQueue,
    spikeStatus,
    previewManifestPerformers,
    scanStagingFiles,
    previewTagNames,
    reconcileIngestion,
    listTags,
  } as unknown as MediaLibraryNamespace;

  return {
    mediaLibrary,
    spies: {
      listIngestionManifests,
      listIngestionTasks,
      previewManifestPerformers,
      scanStagingFiles,
      reconcileIngestion,
    },
  };
}

describe('ingestion polling pure helpers (#152)', () => {
  it('only enables polling when panel is active, page is visible, and work is active', () => {
    expect(
      shouldPollIngestionServer({
        active: false,
        pageVisible: true,
        hasRunningHostTask: true,
        hasLocalExecution: true,
        busyOp: 'fetch',
      }),
    ).toBe(false);
    expect(
      shouldPollIngestionServer({
        active: true,
        pageVisible: false,
        hasRunningHostTask: true,
        hasLocalExecution: false,
        busyOp: null,
      }),
    ).toBe(false);
    expect(
      shouldPollIngestionServer({
        active: true,
        pageVisible: true,
        hasRunningHostTask: false,
        hasLocalExecution: false,
        busyOp: null,
      }),
    ).toBe(false);
    expect(
      shouldPollIngestionServer({
        active: true,
        pageVisible: true,
        hasRunningHostTask: true,
        hasLocalExecution: false,
        busyOp: null,
      }),
    ).toBe(true);
    expect(
      shouldPollIngestionServer({
        active: true,
        pageVisible: true,
        hasRunningHostTask: false,
        hasLocalExecution: true,
        busyOp: null,
      }),
    ).toBe(true);
    expect(
      shouldPollIngestionServer({
        active: true,
        pageVisible: true,
        hasRunningHostTask: false,
        hasLocalExecution: false,
        busyOp: 'fetch',
      }),
    ).toBe(true);
  });

  it('ignores non-semantic pendingQueue.updatedAt churn while changing on semantic queue or manifest updates', () => {
    const m1 = makeManifest();
    const m2 = makeManifest();
    const mUpdated = makeManifest({ updatedAt: '2026-01-16T00:00:00.000Z' });
    const pendingT1 = [makePendingItem({ updatedAt: '2026-01-15T00:00:01.000Z' })];
    const pendingT2 = [makePendingItem({ updatedAt: '2026-01-15T00:00:09.000Z' })];
    const pendingAmbiguous = [makePendingItem({ reason: 'ambiguous' })];

    expect(buildPerformerPreviewKey(null, [], [])).toBeNull();
    expect(buildPerformerPreviewKey(m1, [], pendingT1)).toBe(buildPerformerPreviewKey(m2, [], pendingT2));
    expect(buildPerformerPreviewKey(m1, [], pendingT1)).not.toBe(
      buildPerformerPreviewKey(m1, [], pendingAmbiguous),
    );
    expect(buildPerformerPreviewKey(m1, [], [])).not.toBe(buildPerformerPreviewKey(mUpdated, [], []));
  });
});

describe('IngestionPanel polling lifecycle and sequence guards (#152)', () => {
  it('does not poll on 1.2s interval when visible and idle', async () => {
    vi.useFakeTimers();
    const manifest = makeManifest();
    const { mediaLibrary, spies } = createMockNamespace({
      manifests: () => [manifest],
      tasks: () => [],
      stagedFiles: () => [makeStagedFile(manifest)],
    });

    render(<IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });

    const initialCalls = spies.listIngestionTasks.mock.calls.length;
    expect(initialCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(initialCalls);
  });

  it('polls while a host task is running, pauses when hidden, refreshes on return, stops on completion, and avoids repeated previewManifestPerformers writes', async () => {
    vi.useFakeTimers();
    const manifest = makeManifest();
    let currentTasks: IngestionTask[] = [makeRunningTask()];
    const { mediaLibrary, spies } = createMockNamespace({
      manifests: () => [manifest],
      tasks: () => currentTasks,
      stagedFiles: () => [makeStagedFile(manifest)],
    });

    const { rerender } = render(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('ingestion-row-101'));
    await act(async () => {
      await Promise.resolve();
    });

    expect(spies.previewManifestPerformers).toHaveBeenCalledTimes(1);
    const callsBeforePoll = spies.listIngestionTasks.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3700);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBeGreaterThanOrEqual(callsBeforePoll + 3);
    expect(spies.previewManifestPerformers).toHaveBeenCalledTimes(1);

    rerender(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={false} onCommitted={() => undefined} />,
    );
    const callsWhenHidden = spies.listIngestionTasks.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4800);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsWhenHidden);

    currentTasks = [
      makeRunningTask({
        id: 56,
        status: 'succeeded',
        message: 'Ingested media #101',
        finishedAt: '2026-01-15T00:01:00.000Z',
      }),
    ];
    rerender(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsWhenHidden + 1);
    expect(screen.getByTestId('ingestion-message').textContent).toContain('Ingested media #101');

    const callsAfterComplete = spies.listIngestionTasks.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4800);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsAfterComplete);
  });

  it('pauses polling when document visibilityState becomes hidden and refreshes when visible again', async () => {
    vi.useFakeTimers();
    const manifest = makeManifest({ id: 150 });
    const { mediaLibrary, spies } = createMockNamespace({
      manifests: () => [manifest],
      tasks: () => [makeRunningTask({ targetKey: 'manifest:150' })],
      stagedFiles: () => [makeStagedFile(manifest)],
    });

    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);

    render(<IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });

    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const callsWhileHidden = spies.listIngestionTasks.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4800);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsWhileHidden);

    visibility = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsWhileHidden + 1);
  });

  it('does not enter a write feedback loop when Host previewManifestPerformers bumps pendingQueue.updatedAt', async () => {
    vi.useFakeTimers();
    const manifest = makeManifest({ id: 301, filename: 'pending.mp4', tempPath: '/staging/pending.mp4' });
    let pendingItem = makePendingItem({ id: 7, manifestId: 301, manifestFilename: 'pending.mp4' });
    let bumpSeq = 0;

    const { mediaLibrary, spies } = createMockNamespace({
      manifests: () => [manifest],
      tasks: () => [makeRunningTask({ id: 90, targetKey: 'manifest:301' })],
      pendingQueue: () => [pendingItem],
      stagedFiles: () => [makeStagedFile(manifest)],
    });
    spies.previewManifestPerformers.mockImplementation(async (input: { manifestId: number }) => {
      bumpSeq += 1;
      pendingItem = { ...pendingItem, updatedAt: `2026-01-15T00:00:0${bumpSeq}.000Z` };
      return { ok: true as const, value: makePreview(input.manifestId, [pendingItem]) };
    });

    render(<IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('ingestion-row-301'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(spies.previewManifestPerformers).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4800);
    });
    expect(spies.previewManifestPerformers).toHaveBeenCalledTimes(1);
  });

  it('prevents stale mount reloadServerState from overwriting fresher silent runScan manifests while keeping tasks', async () => {
    const staleManifest = makeManifest({ id: 401, title: 'Old Manifest', filename: 'race.mp4', tempPath: '/staging/race.mp4' });
    const freshManifest = makeManifest({ id: 401, title: 'Fresh Scanned Manifest', filename: 'race.mp4', tempPath: '/staging/race.mp4' });
    const deferredReloadManifests = createDeferred<{ ok: true; value: IngestionManifest[] }>();
    const runningTask = makeRunningTask({ id: 402, targetKey: 'manifest:401', message: 'Host task active' });

    const { mediaLibrary, spies } = createMockNamespace({
      manifests: () => [freshManifest],
      tasks: () => [runningTask],
      stagedFiles: () => [makeStagedFile(freshManifest)],
    });
    spies.listIngestionManifests.mockImplementationOnce(() => deferredReloadManifests.promise);

    render(<IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      deferredReloadManifests.resolve({ ok: true, value: [staleManifest] });
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('ingestion-row-401'));
    expect((screen.getByTestId('ingestion-title-input') as HTMLInputElement).value).toBe('Fresh Scanned Manifest');
    expect(screen.getByTestId('ingestion-busy').textContent).toContain('#402');
  });

  it('invalidates in-flight preview for B when switching A -> B -> A so late B response cannot overwrite A', async () => {
    const manifestA = makeManifest({ id: 501, filename: 'a.mp4', tempPath: '/staging/a.mp4' });
    const manifestB = makeManifest({ id: 502, filename: 'b.mp4', tempPath: '/staging/b.mp4' });
    const pendingA = [makePendingItem({ id: 11, manifestId: 501, rawName: 'ActressA' })];
    const deferredB = createDeferred<{ ok: true; value: ManifestPerformerPreview }>();

    const { mediaLibrary, spies } = createMockNamespace({
      manifests: () => [manifestA, manifestB],
      pendingQueue: () => pendingA,
      stagedFiles: () => [makeStagedFile(manifestA), makeStagedFile(manifestB)],
    });
    spies.previewManifestPerformers.mockImplementation((input: { manifestId: number }) => {
      if (input.manifestId === 501) {
        return Promise.resolve({ ok: true as const, value: makePreview(501, pendingA) });
      }
      return deferredB.promise;
    });

    render(<IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('ingestion-row-501'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('performer-commit-gate')).toBeTruthy();

    fireEvent.click(screen.getByTestId('ingestion-row-502'));
    fireEvent.click(screen.getByTestId('ingestion-row-501'));

    await act(async () => {
      deferredB.resolve({ ok: true, value: makePreview(502, []) });
      await Promise.resolve();
    });
    expect(screen.getByTestId('performer-commit-gate')).toBeTruthy();
  });

  it('skips overlapping slow poll ticks and polls during local reconcile execution until finished', async () => {
    vi.useFakeTimers();
    const manifest = makeManifest({ id: 601, filename: 'slow.mp4', tempPath: '/staging/slow.mp4' });
    const deferredReconcile = createDeferred<{
      ok: true;
      value: {
        ok: true;
        reconciledCount: number;
        copiedNotDeletedFixed: number;
        movedNotIndexedFixed: number;
        indexedButMissingMarked: number;
        errors: string[];
        manifests: readonly IngestionManifest[];
      };
    }>();
    const deferredPollTasks = createDeferred<{ ok: true; value: IngestionTask[] }>();

    const { mediaLibrary, spies } = createMockNamespace({
      manifests: () => [manifest],
      tasks: () => [],
      stagedFiles: () => [makeStagedFile(manifest)],
    });
    spies.reconcileIngestion.mockImplementationOnce(() => deferredReconcile.promise);

    render(<IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />);
    await act(async () => {
      await Promise.resolve();
    });
    const callsAfterMount = spies.listIngestionTasks.mock.calls.length;

    spies.listIngestionTasks.mockImplementationOnce(() => deferredPollTasks.promise);
    fireEvent.click(screen.getByTestId('ingestion-reconcile-btn'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1250);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsAfterMount + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2400);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsAfterMount + 1);

    await act(async () => {
      deferredPollTasks.resolve({ ok: true, value: [] });
      await Promise.resolve();
    });
    await act(async () => {
      deferredReconcile.resolve({
        ok: true,
        value: {
          ok: true,
          reconciledCount: 0,
          copiedNotDeletedFixed: 0,
          movedNotIndexedFixed: 0,
          indexedButMissingMarked: 0,
          errors: [],
          manifests: [manifest],
        },
      });
      await Promise.resolve();
    });

    const callsAfterReconcile = spies.listIngestionTasks.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4800);
    });
    expect(spies.listIngestionTasks.mock.calls.length).toBe(callsAfterReconcile);
  });

  it('discards out-of-order slow reloadServerState responses so stale snapshots never overwrite newer state', async () => {
    const staleManifest = makeManifest({ id: 201, title: 'Stale Title', filename: 'stale.mp4' });
    const freshManifest = makeManifest({ id: 201, title: 'Fresh Title', filename: 'stale.mp4' });
    const firstManifests = createDeferred<{ ok: true; value: IngestionManifest[] }>();
    const secondManifests = createDeferred<{ ok: true; value: IngestionManifest[] }>();
    let callIdx = 0;

    const { mediaLibrary } = createMockNamespace({
      manifests: () => [freshManifest],
      stagedFiles: () => [makeStagedFile(freshManifest)],
    });
    (mediaLibrary.listIngestionManifests as ReturnType<typeof vi.fn>).mockImplementation(() => {
      callIdx += 1;
      if (callIdx === 1) return Promise.resolve({ ok: true as const, value: [freshManifest] });
      if (callIdx === 2) return firstManifests.promise;
      return secondManifests.promise;
    });

    const { rerender } = render(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('ingestion-scan-btn'));
    await act(async () => {
      await Promise.resolve();
    });

    rerender(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={false} onCommitted={() => undefined} />,
    );
    rerender(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />,
    );
    rerender(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={false} onCommitted={() => undefined} />,
    );
    rerender(
      <IngestionPanel t={t} mediaLibrary={mediaLibrary} degraded={false} active={true} onCommitted={() => undefined} />,
    );

    await act(async () => {
      secondManifests.resolve({ ok: true, value: [freshManifest] });
      await Promise.resolve();
    });
    await act(async () => {
      firstManifests.resolve({ ok: true, value: [staleManifest] });
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('ingestion-row-201'));
    const titleInput = screen.getByTestId('ingestion-title-input') as HTMLInputElement;
    expect(titleInput.value).toBe('Fresh Title');
  });
});
