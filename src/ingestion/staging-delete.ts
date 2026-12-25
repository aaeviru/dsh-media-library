import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  joinContainedPath,
  normalizeAbsolutePath,
  VIDEO_EXTENSIONS,
} from '../domain/paths.ts';
import {
  defaultIngestionFileOps,
  moveFileNoOverwrite,
  moveToSafeTrash,
  type IngestionFileOps,
} from '../fs-safe-ops.ts';
import { runMutation } from '../mutations/transaction.ts';
import type {
  DeleteStagingFileInput,
  DeleteStagingFileResult,
  IngestionManifest,
} from '../types.ts';
import { getIngestionManifestById, mapManifestRow } from './manifest-store.ts';
import { findManifestTask } from './task-queue.ts';

/**
 * Safely soft-delete an unindexed video file inside `stagingDir` into `<stagingDir>/.trash` (Issue #26).
 * Enforces selector agreement, filesystem containment, size confirmation binding, collision-proof
 * same-share `rename`, cascade removal of unindexed manifests, and `mutation_log` audit.
 */
export async function softDeleteStagingFile(
  db: DatabaseSync,
  options: DeleteStagingFileInput & {
    readonly stagingDir: string;
    readonly fileOps?: IngestionFileOps | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<DeleteStagingFileResult> {
  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowFn = options.now ?? (() => new Date());
  const rawStaging = options.stagingDir.trim();
  if (!rawStaging) {
    return { ok: false, code: 'INVALID_UNC_ROOT', message: 'Staging directory is not configured.' };
  }
  const normStaging = normalizeAbsolutePath(rawStaging);
  if (!normStaging.ok || !normStaging.path) {
    return {
      ok: false,
      code: 'INVALID_UNC_ROOT',
      message: normStaging.ok ? 'Staging directory is not configured.' : normStaging.message,
    };
  }
  const stagingDir = normStaging.path;
  const stagingPrefix = stagingDir.endsWith('/') ? stagingDir : `${stagingDir}/`;
  if (options.manifestId === undefined && options.relativePath === undefined) {
    return { ok: false, code: 'INVALID_INPUT', message: 'Either manifestId or relativePath is required.' };
  }
  if (!Number.isInteger(options.expectedFileSize) || options.expectedFileSize < 0) {
    return { ok: false, code: 'INVALID_INPUT', message: 'expectedFileSize must be a non-negative integer.' };
  }

  let manifestFromId: IngestionManifest | null = null;
  let pathFromManifest: string | null = null;
  if (options.manifestId !== undefined) {
    if (!Number.isInteger(options.manifestId) || options.manifestId <= 0) {
      return { ok: false, code: 'INVALID_INPUT', message: 'manifestId must be a positive integer.' };
    }
    manifestFromId = getIngestionManifestById(db, options.manifestId);
    if (!manifestFromId) {
      return { ok: false, code: 'MANIFEST_NOT_FOUND', message: `Manifest #${options.manifestId} not found.` };
    }
    if (manifestFromId.state === 'indexed' || manifestFromId.indexedMediaId !== null) {
      return {
        ok: false,
        code: 'ALREADY_INDEXED',
        message: `Manifest #${manifestFromId.id} is already indexed and cannot be deleted from staging.`,
      };
    }
    const normTemp = normalizeAbsolutePath(manifestFromId.tempPath);
    if (
      !normTemp.ok ||
      !normTemp.path.startsWith(stagingPrefix) ||
      normTemp.path.length <= stagingPrefix.length ||
      !VIDEO_EXTENSIONS.has(path.posix.extname(normTemp.path).toLowerCase())
    ) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message:
          'PATH_TRAVERSAL_REJECTED: source must be a video inside the Host staging directory. Re-scan staging or update stagingDir before retrying.',
      };
    }
    pathFromManifest = normTemp.path;
  }

  let pathFromRelative: string | null = null;
  if (options.relativePath !== undefined) {
    if (!options.relativePath.trim()) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `PATH_TRAVERSAL_REJECTED: Rejected staging relative path '${options.relativePath}': must be a relative video file inside stagingDir.`,
      };
    }
    const joined = joinContainedPath(stagingDir, options.relativePath);
    if (
      !joined.ok ||
      !joined.path.startsWith(stagingPrefix) ||
      joined.path.length <= stagingPrefix.length ||
      !VIDEO_EXTENSIONS.has(path.posix.extname(joined.path).toLowerCase())
    ) {
      return {
        ok: false,
        code: 'PATH_TRAVERSAL_REJECTED',
        message: `PATH_TRAVERSAL_REJECTED: Rejected staging relative path '${options.relativePath}': must be a relative video file inside stagingDir.`,
      };
    }
    pathFromRelative = joined.path;
  }

  if (pathFromManifest !== null && pathFromRelative !== null && pathFromManifest !== pathFromRelative) {
    return {
      ok: false,
      code: 'PATH_MISMATCH',
      message: 'manifestId and relativePath refer to different staging files.',
    };
  }

  const sourcePath = pathFromManifest ?? pathFromRelative!;
  const relFromStaging = sourcePath.slice(stagingPrefix.length);
  const relSegments = relFromStaging.split('/').filter(Boolean);
  if (relSegments.length === 0 || relSegments.some((seg) => seg.startsWith('.'))) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Refused to delete hidden or .trash path inside stagingDir: ${relFromStaging}`,
    };
  }

  // Match all manifests for this exact filesystem path (never bare basename).
  const allManifestRows = db.prepare('SELECT * FROM ingestion_manifests').all() as Array<Record<string, unknown>>;
  const matchingManifests = allManifestRows
    .map(mapManifestRow)
    .filter((m) => {
      const normM = normalizeAbsolutePath(m.tempPath);
      return normM.ok && normM.path === sourcePath;
    });

  for (const m of matchingManifests) {
    if (m.state === 'indexed' || m.indexedMediaId !== null) {
      return { ok: false, code: 'ALREADY_INDEXED', message: `Manifest #${m.id} is already indexed and cannot be deleted.` };
    }
    const activeTask = findManifestTask(db, m.id);
    if (activeTask) {
      return { ok: false, code: 'IN_PROGRESS', message: `Task #${activeTask.id} currently freezes this staging file.` };
    }
  }

  // Check indexed media_files independently of manifest state.
  const mediaRows = db
    .prepare(
      `SELECT mf.id, mf.relative_path, mr.canonical_unc_root
       FROM media_files mf
       JOIN media_roots mr ON mr.id = mf.root_id`,
    )
    .all() as Array<{ id: number; relative_path: string; canonical_unc_root: string }>;
  for (const row of mediaRows) {
    const mediaAbs = joinContainedPath(row.canonical_unc_root.trim(), row.relative_path);
    if (mediaAbs.ok && mediaAbs.path === sourcePath) {
      return {
        ok: false,
        code: 'ALREADY_INDEXED',
        message: `File matches indexed library media #${row.id} and cannot be deleted from staging.`,
      };
    }
  }

  const trashMove = await moveToSafeTrash({
    baseDir: stagingDir,
    sourcePath,
    missingSourceMessage: `Staging file not found: ${relFromStaging}`,
    moveFailedPrefix: 'Failed to move staging file to .trash',
    fileOps,
    now: nowFn,
    expectedFileSize: options.expectedFileSize,
    onFileChangedMessage: (expected, actual) =>
      `Staging file size changed since confirmation (expected ${expected} bytes, found ${actual} bytes). Refresh and confirm again.`,
  });
  if (!trashMove.ok) {
    return trashMove;
  }
  const { trashPath, trashRelativePath, fileSize: actualSize, leafFilename: basename } = trashMove;

  const manifestIds = matchingManifests.map((m) => m.id);
  const auditOutcome = runMutation(
    db,
    'staging.soft_delete',
    (env) => {
      for (const id of manifestIds) {
        env.db.prepare('DELETE FROM ingestion_manifests WHERE id = ?').run(id);
      }
      return {
        payload: {
          filename: basename,
          relativePath: relFromStaging,
          trashRelativePath,
          fileSize: actualSize,
          manifestIds,
        },
        result: { deletedManifestIds: manifestIds, trashRelativePath },
      };
    },
    { now: nowFn },
  );

  if (!auditOutcome.ok) {
    // Roll back the filesystem move so a DB failure never leaves an unaudited orphan in .trash.
    const rollback = await moveFileNoOverwrite(trashPath, sourcePath, fileOps);
    if (rollback.ok) {
      return {
        ok: false,
        code: 'TRASH_MOVE_FAILED',
        message: `DB cleanup/audit failed; rolled back file to original staging path: ${auditOutcome.message}`,
      };
    }
    return {
      ok: false,
      code: 'TRASH_MOVE_FAILED',
      message: `File moved to ${trashRelativePath}, DB cleanup/audit failed (${auditOutcome.message}), and rollback failed (${rollback.error instanceof Error ? rollback.error.message : String(rollback.error)}).`,
      trashRelativePath,
      fileSize: actualSize,
    };
  }

  return {
    ok: true,
    message: `Moved '${basename}' to ${trashRelativePath}.`,
    deletedManifestId: manifestFromId?.id ?? manifestIds[0] ?? null,
    trashRelativePath,
    fileSize: actualSize,
  };
}
