import type { DatabaseSync } from 'node:sqlite';
import { resolveMediaRootPath } from '../domain/paths.ts';
import {
  checkExistingTarget,
  defaultIngestionFileOps,
  inspectContainedFile,
  type IngestionFileOps,
} from '../fs-safe-ops.ts';
import type {
  IngestionManifest,
  IngestionPhase,
  MediaRootConfig,
  ReconcileIngestionResult,
} from '../types.ts';
import { indexManifestIntoDatabase, validateManifestPaths } from './commit.ts';
import { listIngestionManifests, mapManifestRow } from './manifest-store.ts';

function listPendingReconcileManifestPage(
  db: DatabaseSync,
  afterId: number,
  limit: number,
): IngestionManifest[] {
  const rows = db
    .prepare(
      `SELECT *
       FROM ingestion_manifests
       WHERE state IN ('moving', 'failed', 'indexed')
         AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
    )
    .all(afterId, limit) as Array<Record<string, unknown>>;
  return rows.map(mapManifestRow);
}

/**
 * Reconcile crash points across `moving`, `failed`, and `indexed` manifests (`B5`):
 * - `copied-not-deleted`: indexed & verified destination exists -> delete remaining temp file.
 * - `moved-not-indexed`: verified destination exists without DB row -> finish DB indexing & delete temp.
 * - `indexed-but-missing`: indexed row whose destination file disappeared -> mark media `missing` and record error.
 */
export async function reconcileIngestionManifests(
  db: DatabaseSync,
  options: {
    readonly roots: readonly MediaRootConfig[];
    readonly stagingDir?: string | undefined;
    readonly onPhase?: ((phase: IngestionPhase) => void) | undefined;
    readonly fileOps?: IngestionFileOps | undefined;
    readonly now?: (() => Date) | undefined;
    readonly pageSize?: number | undefined;
  },
): Promise<ReconcileIngestionResult> {
  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowFn = options.now ?? (() => new Date());
  const rawPageSize = Number(options.pageSize ?? 200);
  const pageSize = Number.isFinite(rawPageSize)
    ? Math.min(Math.max(Math.trunc(rawPageSize), 1), 500)
    : 200;

  let copiedNotDeletedFixed = 0;
  let movedNotIndexedFixed = 0;
  let indexedButMissingMarked = 0;
  const errors: string[] = [];

  let afterId = 0;
  for (;;) {
    const page = listPendingReconcileManifestPage(db, afterId, pageSize);
    if (page.length === 0) break;

    for (const m of page) {
      afterId = m.id;
      try {
        const resolution = resolveMediaRootPath({
          roots: options.roots,
          rootId: m.targetRootId,
          relativePath: m.targetRelativePath,
        });
        if (!resolution.ok) throw new Error(resolution.message);
        if (m.reviewDecision !== 'approved') throw new Error('REVIEW_REQUIRED: recovery requires human approval.');
        options.onPhase?.('validation');
        const destPath = resolution.path;
        const destInspect = await inspectContainedFile(resolution.canonicalRoot, destPath, fileOps, true);
        if (!destInspect.ok) {
          throw new Error(`${destInspect.code}: ${destInspect.message}`);
        }
        if (m.state === 'indexed' && m.indexedMediaId !== null && !destInspect.present) {
          db.prepare(`UPDATE media_files SET status = 'missing' WHERE id = ?`).run(m.indexedMediaId);
          db.prepare('UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?').run(
            'INDEXED_BUT_MISSING: destination missing.',
            nowFn().toISOString(),
            m.id,
          );
          indexedButMissingMarked += 1;
          continue;
        }
        const validatedPaths = validateManifestPaths(m, options.stagingDir, true);
        if (!destInspect.present || destInspect.fileSize !== m.fileSize) {
          throw new Error('Destination missing or size mismatched; recovery remains unresolved.');
        }
        const srcInspect = await inspectContainedFile(validatedPaths.stagingDir!, m.tempPath, fileOps, false);
        if (!srcInspect.ok) {
          throw new Error(`${srcInspect.code}: ${srcInspect.message}`);
        }
        const sourceExists = srcInspect.present;
        if (sourceExists) {
          options.onPhase?.('quick_check');
          await checkExistingTarget(fileOps, m.tempPath, destPath, m.fileSize);
        }
        // An absent source after an approved completed move needs only catalog registration.
        const alreadyIndexed = m.state === 'indexed' && m.indexedMediaId !== null;
        if (!alreadyIndexed) {
          options.onPhase?.('index');
          indexManifestIntoDatabase(db, m, nowFn().toISOString());
          movedNotIndexedFixed += 1;
        }
        if (sourceExists) {
          options.onPhase?.('cleanup');
          validateManifestPaths(m, options.stagingDir, true);
          await fileOps.removeFile(m.tempPath);
          db.prepare('UPDATE ingestion_manifests SET last_error = NULL, updated_at = ? WHERE id = ?').run(
            nowFn().toISOString(),
            m.id,
          );
          if (alreadyIndexed) copiedNotDeletedFixed += 1;
        }
      } catch (err) {
        const message = `Manifest #${m.id}: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(message);
        db.prepare('UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?').run(
          message,
          nowFn().toISOString(),
          m.id,
        );
      }
    }

    if (page.length < pageSize) break;
  }

  return {
    ok: errors.length === 0,
    reconciledCount: copiedNotDeletedFixed + movedNotIndexedFixed + indexedButMissingMarked,
    copiedNotDeletedFixed,
    movedNotIndexedFixed,
    indexedButMissingMarked,
    errors,
    manifests: listIngestionManifests(db),
  };
}
