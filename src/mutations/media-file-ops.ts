import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  defaultIngestionFileOps,
  ensureContainedDirectory,
  moveFileNoOverwrite,
  verifyLocalFilesystemContainment,
  type IngestionFileOps,
} from '../fs-safe-ops.ts';
import { findManifestTask } from '../ingestion/ingestion-service.ts';
import { normalizePath } from '../paths.ts';
import type {
  DeleteMediaErrorCode,
  DeleteMediaInput,
  DeleteMediaResult,
  IngestionTask,
  MediaRootConfig,
  MoveMediaErrorCode,
  MoveMediaInput,
  MoveMediaResult,
} from '../types.ts';
import { abort, isPositiveInteger, runMutation, type MutationOutcome } from './transaction.ts';

interface MediaFileLookupRow {
  readonly id: number;
  readonly root_id: string;
  readonly relative_path: string;
  readonly filename: string;
  readonly status: string;
  readonly revision: number;
  readonly root_enabled: number | null;
}

function parseMediaId(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function hasForbiddenRawPathFields(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const record = input as Record<string, unknown>;
  return record.uncPath !== undefined || record.tempPath !== undefined;
}

/**
 * Resolve realpaths when `boundaryDir` exists on disk so mapped drives or symlinked aliases
 * pointing to the same physical directory as `candidateDir` are still caught.
 */
export async function isDirectoryInsideOrEqualRealpath(
  candidateDir: string,
  boundaryDir: string,
): Promise<boolean> {
  let boundaryReal: string;
  try {
    boundaryReal = await fsp.realpath(boundaryDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
  const candidateReal = await fsp.realpath(candidateDir);
  const normBoundary = normalizePath(boundaryReal);
  const normCandidate = normalizePath(candidateReal);
  if (!normBoundary.ok || !normCandidate.ok) return false;
  if (normCandidate.path === normBoundary.path) return true;
  const boundaryPrefix = normBoundary.path.endsWith('/') ? normBoundary.path : `${normBoundary.path}/`;
  return normCandidate.path.startsWith(boundaryPrefix);
}

function lookupMediaFile(db: DatabaseSync, numericId: number): MediaFileLookupRow | undefined {
  return db
    .prepare(
      `SELECT mf.id, mf.root_id, mf.relative_path, mf.filename, mf.status, mf.revision,
              mr.enabled AS root_enabled
       FROM media_files mf
       LEFT JOIN media_roots mr ON mr.id = mf.root_id
       WHERE mf.id = ?`,
    )
    .get(numericId) as MediaFileLookupRow | undefined;
}

function intersectDbRootEnabled(
  roots: readonly MediaRootConfig[],
  rootId: string,
  dbRootEnabled: number | null,
): readonly MediaRootConfig[] {
  if (dbRootEnabled === null) return roots;
  return roots.map((root) =>
    root.rootId === rootId ? { ...root, enabled: root.enabled && dbRootEnabled === 1 } : root,
  );
}

function findActiveLinkedManifestTask(db: DatabaseSync, numericId: number): IngestionTask | null {
  const linked = db
    .prepare('SELECT id FROM ingestion_manifests WHERE indexed_media_id = ?')
    .all(numericId) as Array<{ id: number }>;
  for (const row of linked) {
    const active = findManifestTask(db, Number(row.id));
    if (active) return active;
  }
  return null;
}

export async function moveIndexedMediaFile(
  db: DatabaseSync,
  options: MoveMediaInput & {
    readonly roots: readonly MediaRootConfig[];
    readonly stagingDir: string;
    readonly fileOps?: IngestionFileOps | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<MoveMediaResult> {
  if (hasForbiddenRawPathFields(options)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: 'Client must submit mediaId and targetSubdir, not raw uncPath or tempPath.',
    };
  }

  const numericId = parseMediaId(options?.mediaId);
  if (numericId === null) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: `Invalid mediaId: ${String(options?.mediaId)}`,
    };
  }
  if (!isPositiveInteger(options?.expectedRevision)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'expectedRevision must be a positive integer.',
    };
  }
  const rawStaging = typeof options?.stagingDir === 'string' ? options.stagingDir.trim() : '';
  if (!rawStaging) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'stagingDir is required to enforce the staging boundary.',
    };
  }
  const stagingNorm = normalizePath(rawStaging);
  if (!stagingNorm.ok) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: stagingNorm.message,
    };
  }

  if (typeof options.targetSubdir !== 'string') {
    return {
      ok: false,
      code: 'INVALID_TARGET_SUBDIR',
      message: 'Target subdirectory must be a string.',
    };
  }
  const subdirRes = normalizePath(options.targetSubdir.trim());
  if (!subdirRes.ok) {
    return {
      ok: false,
      code: subdirRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_TARGET_SUBDIR',
      message: subdirRes.message,
    };
  }
  if (subdirRes.path.length === 0) {
    return {
      ok: false,
      code: 'INVALID_TARGET_SUBDIR',
      message: 'Target subdirectory must be a non-empty folder path under the media root.',
    };
  }
  if (subdirRes.path.startsWith('/') || /^[A-Za-z]:/.test(subdirRes.path)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Target subdirectory must be a relative path without leading slash or drive letter: ${options.targetSubdir}`,
    };
  }
  const subdirSegments = subdirRes.path.split('/');
  if (subdirSegments.some((seg) => seg.startsWith('.'))) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Target subdirectory must not contain '.', '..', or hidden/'.trash' segments: ${options.targetSubdir}`,
    };
  }
  if (
    subdirSegments.some(
      (seg) => /[<>:"|?*]/.test(seg) || /[\u0000-\u001f\u007f]/.test(seg) || seg.endsWith('.'),
    )
  ) {
    return {
      ok: false,
      code: 'INVALID_TARGET_SUBDIR',
      message: `Target subdirectory contains invalid Windows folder characters or trailing dot: ${options.targetSubdir}`,
    };
  }
  const targetSubdir = subdirRes.path;

  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowFn = options.now ?? (() => new Date());

  const row = lookupMediaFile(db, numericId);
  if (!row) {
    return {
      ok: false,
      code: 'MEDIA_NOT_FOUND',
      message: `Media #${numericId} does not exist.`,
    };
  }
  if (Number(row.revision) !== options.expectedRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      message: `Media #${numericId} changed (expected revision ${options.expectedRevision}, current ${row.revision}); reload and retry.`,
    };
  }

  const activeTask = findActiveLinkedManifestTask(db, numericId);
  if (activeTask) {
    return {
      ok: false,
      code: 'IN_PROGRESS',
      message: `Task #${activeTask.id} currently freezes a manifest linked to media #${numericId}.`,
    };
  }

  const effectiveRoots = intersectDbRootEnabled(options.roots, row.root_id, row.root_enabled);
  const rootConfig = effectiveRoots.find((r) => r.rootId === row.root_id);
  if (!rootConfig) {
    return {
      ok: false,
      code: 'UNMAPPED_ROOT',
      message: `Unknown media root ID: ${row.root_id}`,
    };
  }
  if (!rootConfig.enabled) {
    return {
      ok: false,
      code: 'DISABLED_ROOT',
      message: `Media root '${row.root_id}' (${rootConfig.label}) is currently disabled.`,
    };
  }
  const normRoot = normalizePath(rootConfig.canonicalUncRoot.trim());
  if (!normRoot.ok || !normRoot.path.startsWith('//')) {
    return {
      ok: false,
      code: 'INVALID_UNC_ROOT',
      message: normRoot.ok
        ? `Root path must start with a UNC prefix: ${rootConfig.canonicalUncRoot}`
        : normRoot.message,
    };
  }
  const canonicalRoot = normRoot.path;

  if (!row.relative_path || row.relative_path.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_RELATIVE_PATH',
      message: 'Relative media path must be non-empty.',
    };
  }
  const srcRes = normalizePath(canonicalRoot, row.relative_path);
  if (!srcRes.ok) {
    return {
      ok: false,
      code: srcRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      message: srcRes.message,
    };
  }

  const leafFilename = path.posix.basename(srcRes.path);
  const newRelRes = normalizePath(targetSubdir, leafFilename);
  if (!newRelRes.ok) {
    return {
      ok: false,
      code: newRelRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      message: newRelRes.message,
    };
  }
  const newRelativePath = newRelRes.path;

  const destRes = normalizePath(canonicalRoot, targetSubdir, leafFilename);
  if (!destRes.ok) {
    return {
      ok: false,
      code: destRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      message: destRes.message,
    };
  }

  if (srcRes.path === destRes.path) {
    return {
      ok: false,
      code: 'SAME_TARGET',
      message: `Media #${numericId} is already located at '${newRelativePath}'.`,
    };
  }

  const stagingPrefix = stagingNorm.path.endsWith('/') ? stagingNorm.path : `${stagingNorm.path}/`;
  if (destRes.path === stagingNorm.path || destRes.path.startsWith(stagingPrefix)) {
    return {
      ok: false,
      code: 'INVALID_TARGET_SUBDIR',
      message: 'Cannot move an indexed video into the staging temp directory.',
    };
  }

  const collision = db
    .prepare('SELECT id FROM media_files WHERE root_id = ? AND id <> ? AND relative_path = ? LIMIT 1')
    .get(row.root_id, numericId, newRelativePath) as { id: number } | undefined;
  if (collision) {
    return {
      ok: false,
      code: 'TARGET_EXISTS',
      message: `Target path '${newRelativePath}' is already indexed by media #${collision.id}.`,
    };
  }

  if (fileOps === defaultIngestionFileOps) {
    const srcCheck = await verifyLocalFilesystemContainment(canonicalRoot, srcRes.path, true);
    if (!srcCheck.ok) {
      return { ok: false, code: srcCheck.code, message: srcCheck.message };
    }
  } else if (!(await fileOps.exists(srcRes.path))) {
    return {
      ok: false,
      code: 'FILE_NOT_FOUND',
      message: `Source file not found: ${row.relative_path}`,
    };
  }

  const destDirRes = normalizePath(canonicalRoot, targetSubdir);
  if (!destDirRes.ok) {
    return {
      ok: false,
      code: destDirRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_TARGET_SUBDIR',
      message: destDirRes.message,
    };
  }
  const destDir = destDirRes.path;

  try {
    if (fileOps === defaultIngestionFileOps) {
      let stagingReal: string | null = null;
      try {
        stagingReal = await fsp.realpath(stagingNorm.path);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      }
      if (stagingReal !== null) {
        const rootReal = await fsp.realpath(canonicalRoot);
        const normStagingReal = normalizePath(stagingReal);
        const projectedDestDir = normalizePath(rootReal, targetSubdir);
        if (normStagingReal.ok && projectedDestDir.ok) {
          const stagingRealPrefix = normStagingReal.path.endsWith('/')
            ? normStagingReal.path
            : `${normStagingReal.path}/`;
          if (
            projectedDestDir.path === normStagingReal.path ||
            projectedDestDir.path.startsWith(stagingRealPrefix)
          ) {
            return {
              ok: false,
              code: 'INVALID_TARGET_SUBDIR',
              message: 'Cannot move an indexed video into the staging temp directory.',
            };
          }
        }
      }
    }
    const destCheck = await ensureContainedDirectory(canonicalRoot, destDir, fileOps);
    if (!destCheck.ok) {
      return { ok: false, code: destCheck.code, message: destCheck.message };
    }
    if (fileOps === defaultIngestionFileOps && (await isDirectoryInsideOrEqualRealpath(destDir, stagingNorm.path))) {
      return {
        ok: false,
        code: 'INVALID_TARGET_SUBDIR',
        message: 'Cannot move an indexed video into the staging temp directory.',
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'MOVE_FAILED',
      message: `Failed to prepare destination directory '${targetSubdir}': ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const moveRes = await moveFileNoOverwrite(srcRes.path, destRes.path, fileOps);
  if (!moveRes.ok) {
    if (moveRes.collision) {
      return {
        ok: false,
        code: 'TARGET_EXISTS',
        message: `Target file already exists on disk: ${newRelativePath}`,
      };
    }
    return {
      ok: false,
      code: 'MOVE_FAILED',
      message: `Failed to move file to '${newRelativePath}': ${moveRes.error instanceof Error ? moveRes.error.message : String(moveRes.error)}`,
    };
  }

  let txAbort: { readonly code: MoveMediaErrorCode; readonly message: string } | null = null;
  let dbOutcome: MutationOutcome<{
    readonly mediaId: string;
    readonly rootId: string;
    readonly previousRelativePath: string;
    readonly relativePath: string;
    readonly revision: number;
  }>;
  try {
    dbOutcome = runMutation(
      db,
      'media.move',
      (env) => {
        const current = lookupMediaFile(env.db, numericId);
        if (!current) {
          txAbort = { code: 'MEDIA_NOT_FOUND', message: `Media #${numericId} does not exist.` };
          abort('MEDIA_NOT_FOUND', txAbort.message);
        }
        if (Number(current.revision) !== options.expectedRevision) {
          txAbort = {
            code: 'REVISION_CONFLICT',
            message: `Media #${numericId} changed (expected revision ${options.expectedRevision}, current ${current.revision}); reload and retry.`,
          };
          abort('REVISION_CONFLICT', txAbort.message);
        }

        const txCollision = env.db
          .prepare('SELECT id FROM media_files WHERE root_id = ? AND id <> ? AND relative_path = ? LIMIT 1')
          .get(current.root_id, numericId, newRelativePath) as { id: number } | undefined;
        if (txCollision) {
          txAbort = {
            code: 'TARGET_EXISTS',
            message: `Target path '${newRelativePath}' is already indexed by media #${txCollision.id}.`,
          };
          abort('INVALID_INPUT', txAbort.message);
        }

        const txActive = findActiveLinkedManifestTask(env.db, numericId);
        if (txActive) {
          txAbort = {
            code: 'IN_PROGRESS',
            message: `Task #${txActive.id} currently freezes a manifest linked to media #${numericId}.`,
          };
          abort('IN_PROGRESS', txAbort.message);
        }

        const updateInfo = env.db
          .prepare(
            `UPDATE media_files
             SET relative_path = ?, status = 'indexed', revision = revision + 1
             WHERE id = ? AND revision = ?`,
          )
          .run(newRelativePath, numericId, options.expectedRevision);
        if (updateInfo.changes !== 1) {
          txAbort = {
            code: 'REVISION_CONFLICT',
            message: `Media #${numericId} changed concurrently; reload and retry.`,
          };
          abort('REVISION_CONFLICT', txAbort.message);
        }

        env.db
          .prepare(
            `UPDATE ingestion_manifests
             SET target_relative_path = ?, updated_at = ?
             WHERE indexed_media_id = ? AND target_root_id = ?`,
          )
          .run(newRelativePath, env.now, numericId, current.root_id);

        const nextRevision = Number(current.revision) + 1;
        return {
          payload: {
            mediaId: numericId,
            rootId: current.root_id,
            fromRelativePath: current.relative_path,
            toRelativePath: newRelativePath,
            previousRevision: Number(current.revision),
            revision: nextRevision,
          },
          result: {
            mediaId: String(numericId),
            rootId: current.root_id,
            previousRelativePath: current.relative_path,
            relativePath: newRelativePath,
            revision: nextRevision,
          },
        };
      },
      { now: nowFn },
    );
  } catch (error) {
    dbOutcome = {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
      failures: [],
    };
  }

  if (!dbOutcome.ok) {
    const rollback = await moveFileNoOverwrite(destRes.path, srcRes.path, fileOps);
    if (rollback.ok) {
      const code: MoveMediaErrorCode = txAbort ? (txAbort as { code: MoveMediaErrorCode }).code : 'MOVE_FAILED';
      const message = txAbort
        ? (txAbort as { message: string }).message
        : `Database update failed; rolled back file move to original location: ${dbOutcome.message}`;
      return { ok: false, code, message };
    }
    return {
      ok: false,
      code: 'MOVE_FAILED',
      message: `File moved to '${newRelativePath}', DB update failed (${dbOutcome.message}), and rollback failed (${rollback.error instanceof Error ? rollback.error.message : String(rollback.error)}).`,
    };
  }

  return {
    ok: true,
    message: `Moved '${leafFilename}' to '${newRelativePath}'.`,
    mediaId: dbOutcome.mediaId,
    rootId: dbOutcome.rootId,
    previousRelativePath: dbOutcome.previousRelativePath,
    relativePath: dbOutcome.relativePath,
    revision: dbOutcome.revision,
    mutationId: dbOutcome.mutationId,
  };
}

export async function softDeleteIndexedMediaFile(
  db: DatabaseSync,
  options: DeleteMediaInput & {
    readonly roots: readonly MediaRootConfig[];
    readonly fileOps?: IngestionFileOps | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<DeleteMediaResult> {
  if (hasForbiddenRawPathFields(options)) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: 'Client must submit mediaId and expectedRevision, not raw uncPath or tempPath.',
    };
  }

  const numericId = parseMediaId(options?.mediaId);
  if (numericId === null) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: `Invalid mediaId: ${String(options?.mediaId)}`,
    };
  }
  if (!isPositiveInteger(options?.expectedRevision)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'expectedRevision must be a positive integer.',
    };
  }

  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowFn = options.now ?? (() => new Date());

  const row = lookupMediaFile(db, numericId);
  if (!row) {
    return {
      ok: false,
      code: 'MEDIA_NOT_FOUND',
      message: `Media #${numericId} does not exist.`,
    };
  }
  if (Number(row.revision) !== options.expectedRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      message: `Media #${numericId} changed (expected revision ${options.expectedRevision}, current ${row.revision}); reload and retry.`,
    };
  }

  const activeTask = findActiveLinkedManifestTask(db, numericId);
  if (activeTask) {
    return {
      ok: false,
      code: 'IN_PROGRESS',
      message: `Task #${activeTask.id} currently freezes a manifest linked to media #${numericId}.`,
    };
  }

  const effectiveRoots = intersectDbRootEnabled(options.roots, row.root_id, row.root_enabled);
  const rootConfig = effectiveRoots.find((r) => r.rootId === row.root_id);
  if (!rootConfig) {
    return {
      ok: false,
      code: 'UNMAPPED_ROOT',
      message: `Unknown media root ID: ${row.root_id}`,
    };
  }
  if (!rootConfig.enabled) {
    return {
      ok: false,
      code: 'DISABLED_ROOT',
      message: `Media root '${row.root_id}' (${rootConfig.label}) is currently disabled.`,
    };
  }
  const normRoot = normalizePath(rootConfig.canonicalUncRoot.trim());
  if (!normRoot.ok || !normRoot.path.startsWith('//')) {
    return {
      ok: false,
      code: 'INVALID_UNC_ROOT',
      message: normRoot.ok
        ? `Root path must start with a UNC prefix: ${rootConfig.canonicalUncRoot}`
        : normRoot.message,
    };
  }
  const canonicalRoot = normRoot.path;

  if (!row.relative_path || row.relative_path.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_RELATIVE_PATH',
      message: 'Relative media path must be non-empty.',
    };
  }
  const srcRes = normalizePath(canonicalRoot, row.relative_path);
  if (!srcRes.ok) {
    return {
      ok: false,
      code: srcRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      message: srcRes.message,
    };
  }

  const rootPrefix = canonicalRoot.endsWith('/') ? canonicalRoot : `${canonicalRoot}/`;
  const relFromRoot = srcRes.path.slice(rootPrefix.length);
  if (relFromRoot.split('/').some((seg) => seg.startsWith('.'))) {
    return {
      ok: false,
      code: 'PATH_TRAVERSAL_REJECTED',
      message: `Refused to delete hidden or .trash path inside media root: ${row.relative_path}`,
    };
  }

  let actualSize: number;
  if (fileOps === defaultIngestionFileOps) {
    const srcCheck = await verifyLocalFilesystemContainment(canonicalRoot, srcRes.path, true);
    if (!srcCheck.ok) {
      return { ok: false, code: srcCheck.code, message: srcCheck.message };
    }
    actualSize = srcCheck.fileSize ?? (await fileOps.statSize(srcRes.path));
  } else {
    if (!(await fileOps.exists(srcRes.path))) {
      return {
        ok: false,
        code: 'FILE_NOT_FOUND',
        message: `Source file not found: ${row.relative_path}`,
      };
    }
    actualSize = await fileOps.statSize(srcRes.path);
  }

  const trashDirRes = normalizePath(canonicalRoot, '.trash');
  if (!trashDirRes.ok) {
    return {
      ok: false,
      code: 'TRASH_MOVE_FAILED',
      message: trashDirRes.message,
    };
  }
  const trashDir = trashDirRes.path;
  try {
    const trashCheck = await ensureContainedDirectory(canonicalRoot, trashDir, fileOps);
    if (!trashCheck.ok) {
      return { ok: false, code: trashCheck.code, message: trashCheck.message };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'TRASH_MOVE_FAILED',
      message: `Failed to prepare .trash directory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const leafFilename = path.posix.basename(srcRes.path);
  const ext = path.posix.extname(leafFilename);
  const stem = leafFilename.slice(0, leafFilename.length - ext.length);
  const stamp = nowFn().toISOString().replace(/[:.]/g, '-');

  let trashPath = '';
  let trashRelativePath = '';
  let moved = false;
  let lastMoveError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const trashName = `${stem}.${stamp}-${crypto.randomBytes(4).toString('hex')}${ext}`;
    const trashPathRes = normalizePath(trashDir, trashName);
    if (!trashPathRes.ok) {
      lastMoveError = new Error(trashPathRes.message);
      break;
    }
    trashPath = trashPathRes.path;
    trashRelativePath = `.trash/${trashName}`;
    const moveRes = await moveFileNoOverwrite(srcRes.path, trashPath, fileOps);
    if (moveRes.ok) {
      moved = true;
      break;
    }
    lastMoveError = moveRes.error;
    if (!moveRes.collision) {
      break;
    }
  }
  if (!moved) {
    return {
      ok: false,
      code: 'TRASH_MOVE_FAILED',
      message: `Failed to move media file to .trash: ${lastMoveError instanceof Error ? lastMoveError.message : String(lastMoveError)}`,
    };
  }

  let txAbort: { readonly code: DeleteMediaErrorCode; readonly message: string } | null = null;
  let dbOutcome: MutationOutcome<{
    readonly mediaId: string;
    readonly deletedTagCount: number;
    readonly trashRelativePath: string;
    readonly fileSize: number;
  }>;
  try {
    dbOutcome = runMutation(
      db,
      'media.soft_delete',
      (env) => {
        const current = lookupMediaFile(env.db, numericId);
        if (!current) {
          txAbort = { code: 'MEDIA_NOT_FOUND', message: `Media #${numericId} does not exist.` };
          abort('MEDIA_NOT_FOUND', txAbort.message);
        }
        if (Number(current.revision) !== options.expectedRevision) {
          txAbort = {
            code: 'REVISION_CONFLICT',
            message: `Media #${numericId} changed (expected revision ${options.expectedRevision}, current ${current.revision}); reload and retry.`,
          };
          abort('REVISION_CONFLICT', txAbort.message);
        }

        const txActive = findActiveLinkedManifestTask(env.db, numericId);
        if (txActive) {
          txAbort = {
            code: 'IN_PROGRESS',
            message: `Task #${txActive.id} currently freezes a manifest linked to media #${numericId}.`,
          };
          abort('IN_PROGRESS', txAbort.message);
        }

        const deletedTagCount = Number(
          (env.db.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE media_id = ?').get(numericId) as { c: number }).c,
        );
        const deletedManifestIds = (
          env.db
            .prepare('SELECT id FROM ingestion_manifests WHERE indexed_media_id = ?')
            .all(numericId) as Array<{ id: number }>
        ).map((r) => Number(r.id));

        // Remove non-FK legacy_ids before cascading media_text_fields and deleting media_files.
        env.db
          .prepare(
            `DELETE FROM legacy_ids
             WHERE entity_type = 'text_field'
               AND entity_id IN (SELECT id FROM media_text_fields WHERE media_id = ?)`,
          )
          .run(numericId);
        env.db
          .prepare(`DELETE FROM legacy_ids WHERE entity_type = 'entry' AND entity_id = ?`)
          .run(numericId);

        // Delete linked manifests so ON DELETE SET NULL never leaves orphan state='indexed' rows for Reconcile.
        env.db.prepare('DELETE FROM ingestion_manifests WHERE indexed_media_id = ?').run(numericId);

        const delInfo = env.db
          .prepare('DELETE FROM media_files WHERE id = ? AND revision = ?')
          .run(numericId, options.expectedRevision);
        if (delInfo.changes !== 1) {
          txAbort = {
            code: 'REVISION_CONFLICT',
            message: `Media #${numericId} changed concurrently; reload and retry.`,
          };
          abort('REVISION_CONFLICT', txAbort.message);
        }

        return {
          payload: {
            mediaId: numericId,
            rootId: current.root_id,
            filename: leafFilename,
            relativePath: current.relative_path,
            trashRelativePath,
            fileSize: actualSize,
            deletedTagCount,
            deletedManifestIds,
          },
          result: {
            mediaId: String(numericId),
            deletedTagCount,
            trashRelativePath,
            fileSize: actualSize,
          },
        };
      },
      { now: nowFn },
    );
  } catch (error) {
    dbOutcome = {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
      failures: [],
    };
  }

  if (!dbOutcome.ok) {
    const rollback = await moveFileNoOverwrite(trashPath, srcRes.path, fileOps);
    if (rollback.ok) {
      const code: DeleteMediaErrorCode = txAbort ? (txAbort as { code: DeleteMediaErrorCode }).code : 'TRASH_MOVE_FAILED';
      const message = txAbort
        ? (txAbort as { message: string }).message
        : `Database cleanup failed; rolled back file to original path: ${dbOutcome.message}`;
      return { ok: false, code, message };
    }
    return {
      ok: false,
      code: 'TRASH_MOVE_FAILED',
      message: `File moved to ${trashRelativePath}, DB cleanup failed (${dbOutcome.message}), and rollback failed (${rollback.error instanceof Error ? rollback.error.message : String(rollback.error)}).`,
      trashRelativePath,
      fileSize: actualSize,
    };
  }

  return {
    ok: true,
    message: `Moved '${leafFilename}' to ${trashRelativePath} and removed catalog record.`,
    mediaId: dbOutcome.mediaId,
    deletedTagCount: dbOutcome.deletedTagCount,
    trashRelativePath: dbOutcome.trashRelativePath,
    fileSize: dbOutcome.fileSize,
    mutationId: dbOutcome.mutationId,
  };
}
