import type { DatabaseSync } from 'node:sqlite';
import { hasTable } from '../db/introspect.ts';
import type {
  IngestionPhase,
  IngestionTask,
  IngestionTaskOp,
  IngestionTaskStatus,
} from '../types.ts';

function mapTaskRow(row: Record<string, unknown>, now = new Date()): IngestionTask {
  return {
    id: Number(row.id),
    phase: String(row.phase ?? 'validation') as IngestionPhase,
    phaseStartedAt: String(row.phase_started_at ?? row.started_at),
    waitingWarning:
      row.status === 'running' &&
      now.getTime() - Date.parse(String(row.phase_started_at ?? row.started_at)) >= 30_000,
    targetKey: String(row.target_key),
    op: String(row.op) as IngestionTaskOp,
    status: String(row.status) as IngestionTaskStatus,
    message: String(row.message ?? ''),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at !== null && row.finished_at !== undefined ? String(row.finished_at) : null,
  };
}

/** Look up a single ingestion task by primary key. */
export function getIngestionTaskById(
  db: DatabaseSync,
  taskId: number,
  now: () => Date = () => new Date(),
): IngestionTask | null {
  const row = db
    .prepare('SELECT * FROM ingestion_tasks WHERE id = ?')
    .get(taskId) as Record<string, unknown> | undefined;
  return row ? mapTaskRow(row, now()) : null;
}

/** Locate the task that freezes this reviewed Manifest; unrelated preparation stays available. */
export function findManifestTask(db: DatabaseSync, manifestId: number): IngestionTask | null {
  const row = db
    .prepare(
      `SELECT * FROM ingestion_tasks WHERE status = 'running' AND
    (target_key = ? OR (op = 'reconcile' AND EXISTS
      (SELECT 1 FROM ingestion_manifests WHERE id = ? AND state IN ('moving', 'failed', 'indexed'))))
    ORDER BY id DESC LIMIT 1`,
    )
    .get(`manifest:${manifestId}`, manifestId) as Record<string, unknown> | undefined;
  return row ? mapTaskRow(row) : null;
}

export function updateIngestionPhase(
  db: DatabaseSync,
  taskId: number,
  phase: IngestionPhase,
  now: () => Date,
): void {
  db.prepare(
    `UPDATE ingestion_tasks SET phase = ?, phase_started_at = ?
    WHERE id = ? AND status = 'running' AND phase <> ?`,
  ).run(phase, now().toISOString(), taskId, phase);
}

export function listIngestionTasks(
  db: DatabaseSync,
  limit = 20,
  now: () => Date = () => new Date(),
): IngestionTask[] {
  const safeLimit = Math.min(Math.max(Number(limit), 1), 100);
  const rows = db
    .prepare('SELECT * FROM ingestion_tasks ORDER BY id DESC LIMIT ?')
    .all(safeLimit) as Array<Record<string, unknown>>;
  const tasks = rows.map((row) => mapTaskRow(row, now()));
  // Active work must remain discoverable even after many newer preparation tasks.
  const active = db
    .prepare("SELECT * FROM ingestion_tasks WHERE status = 'running' ORDER BY id DESC")
    .all() as Array<Record<string, unknown>>;
  return [...active.map((row) => mapTaskRow(row, now())), ...tasks.filter((t) => t.status !== 'running')];
}

export function markInterruptedIngestionTasks(
  db: DatabaseSync,
  now: () => Date = () => new Date(),
  liveTaskIds: readonly number[] = [],
): number {
  if (!hasTable(db, 'ingestion_tasks')) return 0;
  const ts = now().toISOString();
  const info = db
    .prepare(
      `UPDATE ingestion_tasks
       SET status = 'interrupted',
           message = CASE WHEN message = '' THEN 'Host restarted while task was running; run Reconcile.' ELSE message || ' (interrupted by Host restart)' END,
           finished_at = ?
       WHERE status = 'running'${liveTaskIds.length ? ` AND id NOT IN (${liveTaskIds.map(() => '?').join(',')})` : ''}`,
    )
    .run(ts, ...liveTaskIds);
  return Number(info.changes);
}

export function startIngestionTask(
  db: DatabaseSync,
  targetKey: string,
  op: IngestionTaskOp,
  message: string,
  now: () => Date = () => new Date(),
): { readonly acquired: true; readonly taskId: number } | { readonly acquired: false; readonly existing: IngestionTask } {
  const ts = now().toISOString();
  db.exec('BEGIN IMMEDIATE;');
  try {
    const running = db
      .prepare(
        `SELECT * FROM ingestion_tasks WHERE status = 'running' AND
        (target_key = ? OR (? IN ('commit', 'reconcile') AND op IN ('commit', 'reconcile'))
         OR (? = 'reconcile' AND op = 'fetch' AND target_key IN
             (SELECT 'manifest:' || id FROM ingestion_manifests WHERE state IN ('moving', 'failed', 'indexed')))
         OR (? = 'fetch' AND op = 'reconcile' AND ? IN
             (SELECT 'manifest:' || id FROM ingestion_manifests WHERE state IN ('moving', 'failed', 'indexed'))))
        ORDER BY id DESC LIMIT 1`,
      )
      .get(targetKey, op, op, op, targetKey) as Record<string, unknown> | undefined;
    if (running) {
      db.exec('COMMIT;');
      return { acquired: false, existing: mapTaskRow(running, now()) };
    }
    const info = db
      .prepare(
        `INSERT INTO ingestion_tasks (target_key, op, status, message, started_at, finished_at, phase_started_at)
         VALUES (?, ?, 'running', ?, ?, NULL, ?)`,
      )
      .run(targetKey, op, message, ts, ts);
    db.exec('COMMIT;');
    return { acquired: true, taskId: Number(info.lastInsertRowid) };
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback error
    }
    throw err;
  }
}

export function finishIngestionTask(
  db: DatabaseSync,
  taskId: number,
  status: 'succeeded' | 'failed',
  message: string,
  now: () => Date = () => new Date(),
): void {
  db.prepare(
    `UPDATE ingestion_tasks SET status = ?, message = ?, finished_at = ? WHERE id = ?`,
  ).run(status, message, now().toISOString(), taskId);
}
