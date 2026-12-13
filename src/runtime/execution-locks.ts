import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  findManifestTask,
  finishIngestionTask,
  listFrozenIngestionManifests,
  listIngestionTasks,
  startIngestionTask,
  updateIngestionPhase,
} from '../ingestion/index.ts';
import { normalizeLabel } from '../mutations/transaction.ts';
import { normalizePerformerName } from '../performers/index.ts';
import type {
  ApplyMediaBackfillInput,
  IngestionPhase,
  IngestionTask,
  MergeTagsInput,
  ResolvePerformerReviewInput,
} from '../types.ts';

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
    const task = listIngestionTasks(db, 1, this.now).find((t) => t.id === taskId);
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

  findTagMergeFreezeTask(db: DatabaseSync, input: MergeTagsInput): IngestionTask | null {
    const ids = [input.sourceTagId, input.targetTagId];
    const tagNames = db
      .prepare(
        `SELECT normalized_name AS name FROM tags WHERE id IN (?, ?)
         UNION SELECT normalized_alias AS name FROM tag_aliases WHERE tag_id IN (?, ?)`,
      )
      .all(...ids, ...ids) as Array<{ name: string }>;
    const names = new Set(tagNames.map((row) => row.name));
    const aliases = db
      .prepare('SELECT normalized_name FROM performer_aliases WHERE tag_id IN (?, ?)')
      .all(...ids) as Array<{ normalized_name: string }>;
    for (const manifest of listFrozenIngestionManifests(db)) {
      const normalTag = manifest.tags.some(
        (tag) =>
          (tag.tagId !== undefined && ids.includes(tag.tagId)) ||
          names.has(normalizeLabel(tag.name)),
      );
      const performerRule = manifest.actresses.some((name) =>
        aliases.some((alias) => alias.normalized_name === normalizePerformerName(name)),
      );
      const performerDecision = db
        .prepare(
          `SELECT 1 FROM performer_review_queue
           WHERE manifest_id = ? AND resolved_tag_id IN (?, ?) AND status = 'resolved' LIMIT 1`,
        )
        .get(manifest.id, ...ids);
      if (normalTag || performerRule || performerDecision) {
        return findManifestTask(db, manifest.id);
      }
    }
    return null;
  }

  findPerformerRuleFreezeTask(db: DatabaseSync, rawName: string): IngestionTask | null {
    const name = normalizePerformerName(rawName);
    for (const manifest of listFrozenIngestionManifests(db)) {
      if (manifest.actresses.some((a) => normalizePerformerName(a) === name)) {
        return findManifestTask(db, manifest.id);
      }
    }
    return null;
  }

  findManifestFreezeTask(db: DatabaseSync, manifestId: number): IngestionTask | null {
    return findManifestTask(db, manifestId);
  }

  findPerformerAliasDeleteFreezeTask(db: DatabaseSync, aliasId: number): IngestionTask | null {
    const alias = db
      .prepare('SELECT raw_alias FROM performer_aliases WHERE id = ?')
      .get(aliasId) as { raw_alias: string } | undefined;
    return alias ? this.findPerformerRuleFreezeTask(db, alias.raw_alias) : null;
  }

  findPerformerReviewFreezeTask(
    db: DatabaseSync,
    input: ResolvePerformerReviewInput,
  ): IngestionTask | null {
    const review = input.reviewId
      ? (db
          .prepare('SELECT manifest_id, raw_name FROM performer_review_queue WHERE id = ?')
          .get(input.reviewId) as { manifest_id: number; raw_name: string } | undefined)
      : undefined;
    const manifestId = review?.manifest_id ?? input.manifestId;
    const active = manifestId ? findManifestTask(db, manifestId) : null;
    const ruleTask =
      input.rememberRule && input.mode !== 'skip'
        ? this.findPerformerRuleFreezeTask(db, review?.raw_name ?? input.rawName ?? '')
        : null;
    return active ?? ruleTask;
  }

  findBackfillPerformerFreezeTask(
    db: DatabaseSync,
    decisions: ApplyMediaBackfillInput['performerDecisions'],
  ): IngestionTask | null {
    if (!Array.isArray(decisions)) return null;
    for (const decision of decisions) {
      if (
        decision &&
        typeof decision === 'object' &&
        decision.mode !== 'skip' &&
        decision.mode !== 'auto' &&
        decision.rememberRule === true &&
        typeof decision.rawName === 'string' &&
        decision.rawName.trim().length > 0
      ) {
        const active = this.findPerformerRuleFreezeTask(db, decision.rawName);
        if (active) return active;
      }
    }
    return null;
  }
}
