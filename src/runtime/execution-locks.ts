import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  finishIngestionTask,
  getIngestionTaskById,
  startIngestionTask,
  updateIngestionPhase,
} from '../ingestion/task-queue.ts';
import type { IngestionPhase, IngestionTask } from '../types.ts';

interface ActiveFileExecution {
  readonly databasePath: string;
  readonly task: IngestionTask;
  readonly isStagingDelete?: boolean;
}

// Config/plugin replacement can create a second service while old async I/O is still alive.
// Keep process-local ownership across module reloads; a true Host restart starts with an empty registry.
const LIVE_TASKS_KEY = Symbol.for('dsh-media-library.live-ingestion-tasks');
const FILE_EXECUTION_KEY = Symbol.for('dsh-media-library.file-ingestion-execution');
const STAGING_MANIFEST_OPS_KEY = Symbol.for('dsh-media-library.staging-manifest-ops');

const hostRuntime = globalThis as typeof globalThis & {
  [LIVE_TASKS_KEY]?: Map<string, Set<number>>;
  [FILE_EXECUTION_KEY]?: ActiveFileExecution;
  [STAGING_MANIFEST_OPS_KEY]?: Map<string, number>;
};

const liveIngestionTasks = (hostRuntime[LIVE_TASKS_KEY] ??= new Map<string, Set<number>>());
const stagingManifestOpsInFlight = (hostRuntime[STAGING_MANIFEST_OPS_KEY] ??= new Map<
  string,
  number
>());

function normalizeRegistryKey(databasePath: string): string {
  return databasePath === ':memory:' ? databasePath : path.resolve(databasePath);
}

export interface ExecutionLocksOptions {
  readonly localDatabasePath: string;
  readonly now: () => Date;
}

export interface FileIngestionTaskRunOptions<T> {
  readonly targetKey: string;
  readonly op: 'commit' | 'reconcile';
  readonly message: string;
  readonly onBusy: (existing: IngestionTask) => T;
  readonly formatFinish: (result: T) => {
    readonly status: 'succeeded' | 'failed';
    readonly message: string;
  };
}

export interface FetchTaskRunOptions<T> {
  readonly targetKey: string;
  readonly message: string;
  readonly onBusy: (existing: IngestionTask) => T;
  readonly formatFinish: (result: T) => {
    readonly status: 'succeeded' | 'failed';
    readonly message: string;
  };
}

export class ExecutionLocks {
  private readonly databasePath: string;
  private readonly now: () => Date;

  constructor(options: ExecutionLocksOptions) {
    this.databasePath = normalizeRegistryKey(options.localDatabasePath);
    this.now = options.now;
  }

  getLiveTaskIds(): number[] {
    return [...(liveIngestionTasks.get(this.databasePath) ?? [])];
  }

  getStagingDeleteBusyMessage(): string | null {
    const activeDelete = hostRuntime[FILE_EXECUTION_KEY];
    if (activeDelete?.databasePath === this.databasePath && activeDelete.isStagingDelete) {
      return activeDelete.task.message || 'Staging soft-delete is currently running.';
    }
    return null;
  }

  async trackStagingOp<T>(fn: () => Promise<T>): Promise<T> {
    stagingManifestOpsInFlight.set(
      this.databasePath,
      (stagingManifestOpsInFlight.get(this.databasePath) ?? 0) + 1,
    );
    try {
      return await fn();
    } finally {
      const nextCount = (stagingManifestOpsInFlight.get(this.databasePath) ?? 1) - 1;
      if (nextCount <= 0) {
        stagingManifestOpsInFlight.delete(this.databasePath);
      } else {
        stagingManifestOpsInFlight.set(this.databasePath, nextCount);
      }
    }
  }

  retainTask(db: DatabaseSync, taskId: number): void {
    const ids = liveIngestionTasks.get(this.databasePath) ?? new Set<number>();
    ids.add(taskId);
    liveIngestionTasks.set(this.databasePath, ids);
    const task = getIngestionTaskById(db, taskId, this.now);
    if (task && task.op !== 'fetch') {
      hostRuntime[FILE_EXECUTION_KEY] = { databasePath: this.databasePath, task };
    }
  }

  releaseTask(taskId: number): void {
    const ids = liveIngestionTasks.get(this.databasePath);
    ids?.delete(taskId);
    if (ids?.size === 0) {
      liveIngestionTasks.delete(this.databasePath);
    }
    const active = hostRuntime[FILE_EXECUTION_KEY];
    if (active?.databasePath === this.databasePath && active.task.id === taskId) {
      delete hostRuntime[FILE_EXECUTION_KEY];
    }
  }

  startFileIngestionTask(
    db: DatabaseSync,
    targetKey: string,
    op: 'commit' | 'reconcile',
    message: string,
  ): ReturnType<typeof startIngestionTask> {
    const active = hostRuntime[FILE_EXECUTION_KEY];
    if (active) {
      const existing = {
        ...active.task,
        waitingWarning: this.now().getTime() - Date.parse(active.task.phaseStartedAt) >= 30_000,
      };
      return { acquired: false as const, existing };
    }
    // No await between process admission, durable acquisition, and ownership registration.
    const lock = startIngestionTask(db, targetKey, op, message, this.now);
    if (lock.acquired) {
      this.retainTask(db, lock.taskId);
    }
    return lock;
  }

  async runFetchTask<T>(
    db: DatabaseSync,
    options: FetchTaskRunOptions<T>,
    fn: () => Promise<T>,
  ): Promise<{ readonly completed: boolean; readonly result: T }> {
    const lock = startIngestionTask(db, options.targetKey, 'fetch', options.message, this.now);
    if (!lock.acquired) {
      return { completed: false, result: options.onBusy(lock.existing) };
    }
    this.retainTask(db, lock.taskId);
    try {
      const result = await fn();
      const finish = options.formatFinish(result);
      finishIngestionTask(db, lock.taskId, finish.status, finish.message, this.now);
      return { completed: true, result };
    } catch (err) {
      finishIngestionTask(
        db,
        lock.taskId,
        'failed',
        err instanceof Error ? err.message : String(err),
        this.now,
      );
      throw err;
    } finally {
      this.releaseTask(lock.taskId);
    }
  }

  async runFileIngestionTask<T>(
    db: DatabaseSync,
    options: FileIngestionTaskRunOptions<T>,
    fn: (onPhase: (phase: IngestionPhase) => void) => Promise<T>,
  ): Promise<T> {
    const lock = this.startFileIngestionTask(db, options.targetKey, options.op, options.message);
    if (!lock.acquired) {
      return options.onBusy(lock.existing);
    }
    try {
      const result = await fn((phase) => {
        updateIngestionPhase(db, lock.taskId, phase, this.now);
        this.retainTask(db, lock.taskId);
      });
      const finish = options.formatFinish(result);
      finishIngestionTask(db, lock.taskId, finish.status, finish.message, this.now);
      return result;
    } catch (err) {
      finishIngestionTask(
        db,
        lock.taskId,
        'failed',
        err instanceof Error ? err.message : String(err),
        this.now,
      );
      throw err;
    } finally {
      this.releaseTask(lock.taskId);
    }
  }

  async acquireFileLock<T>(
    targetKey: string,
    message: string,
    makeBusyError: (busyMessage: string) => T,
    fn: () => Promise<T>,
  ): Promise<T> {
    const active = hostRuntime[FILE_EXECUTION_KEY];
    if (active) {
      return makeBusyError(
        active.task.id > 0
          ? `Task #${active.task.id}: ${active.task.message || 'Another file operation is already running.'}`
          : active.task.message || 'Another file operation is already running.',
      );
    }
    if ((stagingManifestOpsInFlight.get(this.databasePath) ?? 0) > 0) {
      return makeBusyError(
        'Another staging metadata fetch or review operation is currently in progress.',
      );
    }

    const nowIso = this.now().toISOString();
    const syntheticLock: ActiveFileExecution = {
      databasePath: this.databasePath,
      isStagingDelete: true,
      task: {
        id: 0,
        targetKey,
        op: 'commit',
        status: 'running',
        phase: 'cleanup',
        phaseStartedAt: nowIso,
        waitingWarning: false,
        message,
        startedAt: nowIso,
        finishedAt: null,
      },
    };
    hostRuntime[FILE_EXECUTION_KEY] = syntheticLock;

    try {
      return await fn();
    } finally {
      if (hostRuntime[FILE_EXECUTION_KEY] === syntheticLock) {
        delete hostRuntime[FILE_EXECUTION_KEY];
      }
    }
  }
}
