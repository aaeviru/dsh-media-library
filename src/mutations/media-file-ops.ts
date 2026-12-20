import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parsePositiveMediaId } from '../domain/normalize.ts';
import {
  buildSafeTrashFilename,
  defaultIngestionFileOps,
  ensureContainedDirectory,
  moveFileNoOverwrite,
  verifyLocalFilesystemContainment,
  type IngestionFileOps,
} from '../fs-safe-ops.ts';
import { findManifestTask } from '../ingestion/ingestion-service.ts';
import { normalizePath } from '../domain/paths.ts';
import type {
  DeleteMediaErrorCode,
  DeleteMediaInput,
  DeleteMediaResult,
  IngestionTask,
  MediaRootConfig,
  MoveMediaErrorCode,
  MoveMediaInput,
  MoveMediaResult,
  MutationErrorCode,
} from '../types.ts';
import {
  abort,
  isPositiveInteger,
  runMutation,
  type MutationBody,
  type MutationEnv,
  type MutationOutcome,
} from './transaction.ts';

interface MediaFileLookupRow {
  readonly id: number;
  readonly root_id: string;
  readonly relative_path: string;
  readonly filename: string;
  readonly status: string;
  readonly revision: number;
  readonly root_enabled: number | null;
}

type SharedMediaFileOpErrorCode = Extract<MoveMediaErrorCode, DeleteMediaErrorCode>;
type SharedMediaFileOpError = { readonly ok: false; readonly code: SharedMediaFileOpErrorCode; readonly message: string };
type TxAbortFn<TCode extends string> = (code: TCode, message: string, mutationCode?: MutationErrorCode) => never;

const fail = <TCode extends string>(code: TCode, message: string) => ({ ok: false as const, code, message });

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
    boundaryReal = await fsp.realpath(path.toNamespacedPath(boundaryDir));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
  const candidateReal = await fsp.realpath(path.toNamespacedPath(candidateDir));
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

function validateMediaFileOpRequest(
  options: { readonly mediaId?: unknown; readonly expectedRevision?: unknown } | undefined,
  rawPathErrorMessage: string,
): { readonly ok: true; readonly numericId: number; readonly expectedRevision: number } | SharedMediaFileOpError {
  if (options && typeof options === 'object') {
    const record = options as Record<string, unknown>;
    if (record.uncPath !== undefined || record.tempPath !== undefined) {
      return fail('PATH_TRAVERSAL_REJECTED', rawPathErrorMessage);
    }
  }
  const numericId = parsePositiveMediaId(options?.mediaId);
  if (numericId === null) {
    return fail('INVALID_INPUT', `Invalid mediaId: ${String(options?.mediaId)}`);
  }
  if (!isPositiveInteger(options?.expectedRevision)) {
    return fail('INVALID_INPUT', 'expectedRevision must be a positive integer.');
  }
  return { ok: true, numericId, expectedRevision: options.expectedRevision };
}

function resolveMediaFileTarget(
  db: DatabaseSync,
  numericId: number,
  expectedRevision: number,
  roots: readonly MediaRootConfig[],
):
  | {
      readonly ok: true;
      readonly row: MediaFileLookupRow;
      readonly canonicalRoot: string;
      readonly srcPath: string;
      readonly leafFilename: string;
    }
  | SharedMediaFileOpError {
  const row = lookupMediaFile(db, numericId);
  if (!row) return fail('MEDIA_NOT_FOUND', `Media #${numericId} does not exist.`);
  if (Number(row.revision) !== expectedRevision) {
    return fail(
      'REVISION_CONFLICT',
      `Media #${numericId} changed (expected revision ${expectedRevision}, current ${row.revision}); reload and retry.`,
    );
  }
  const activeTask = findActiveLinkedManifestTask(db, numericId);
  if (activeTask) {
    return fail('IN_PROGRESS', `Task #${activeTask.id} currently freezes a manifest linked to media #${numericId}.`);
  }

  const rawRoot = roots.find((r) => r.rootId === row.root_id);
  if (!rawRoot) return fail('UNMAPPED_ROOT', `Unknown media root ID: ${row.root_id}`);
  const rootEnabled = row.root_enabled === null ? rawRoot.enabled : rawRoot.enabled && row.root_enabled === 1;
  if (!rootEnabled) return fail('DISABLED_ROOT', `Media root '${row.root_id}' (${rawRoot.label}) is currently disabled.`);

  const normRoot = normalizePath(rawRoot.canonicalUncRoot.trim());
  if (!normRoot.ok || !normRoot.path.startsWith('//')) {
    return fail(
      'INVALID_UNC_ROOT',
      normRoot.ok ? `Root path must start with a UNC prefix: ${rawRoot.canonicalUncRoot}` : normRoot.message,
    );
  }
  const canonicalRoot = normRoot.path;

  if (!row.relative_path || row.relative_path.trim().length === 0) {
    return fail('INVALID_RELATIVE_PATH', 'Relative media path must be non-empty.');
  }
  const srcRes = normalizePath(canonicalRoot, row.relative_path);
  if (!srcRes.ok) {
    return fail(
      srcRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      srcRes.message,
    );
  }

  return { ok: true, row, canonicalRoot, srcPath: srcRes.path, leafFilename: path.posix.basename(srcRes.path) };
}

async function verifySourceMediaFile(
  canonicalRoot: string,
  srcPath: string,
  relativePath: string,
  fileOps: IngestionFileOps,
  includeFileSize: boolean,
): Promise<
  | { readonly ok: true; readonly fileSize: number }
  | { readonly ok: false; readonly code: 'FILE_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED'; readonly message: string }
> {
  if (fileOps === defaultIngestionFileOps) {
    const srcCheck = await verifyLocalFilesystemContainment(canonicalRoot, srcPath, true);
    if (!srcCheck.ok) return fail(srcCheck.code, srcCheck.message);
    return { ok: true, fileSize: includeFileSize ? (srcCheck.fileSize ?? (await fileOps.statSize(srcPath))) : 0 };
  }
  if (!(await fileOps.exists(srcPath))) {
    return fail('FILE_NOT_FOUND', `Source file not found: ${relativePath}`);
  }
  return { ok: true, fileSize: includeFileSize ? await fileOps.statSize(srcPath) : 0 };
}

async function runMediaFileDbMutationWithRollback<
  TCode extends MoveMediaErrorCode | DeleteMediaErrorCode,
  TResult extends object,
>(params: {
  readonly db: DatabaseSync;
  readonly action: string;
  readonly numericId: number;
  readonly expectedRevision: number;
  readonly srcPath: string;
  readonly movedPath: string;
  readonly fileOps: IngestionFileOps;
  readonly now: () => Date;
  readonly fallbackCode: TCode;
  readonly formatRollbackOk: (dbErr: string) => string;
  readonly formatRollbackFailed: (dbErr: string, rollbackErr: string) => string;
  readonly body: (
    env: MutationEnv,
    current: MediaFileLookupRow,
    abortWith: TxAbortFn<TCode>,
    assertNoActiveLinkedTask: () => void,
  ) => MutationBody<TResult>;
}): Promise<
  | (TResult & { readonly ok: true; readonly mutationId: number })
  | { readonly ok: false; readonly code: TCode; readonly message: string; readonly rollbackFailed: boolean }
> {
  let txAbort: { readonly code: TCode; readonly message: string } | null = null;
  const abortWith: TxAbortFn<TCode> = (code, message, mutationCode) => {
    txAbort = { code, message };
    abort(mutationCode ?? (code as MutationErrorCode), message);
  };

  let dbOutcome: MutationOutcome<TResult>;
  try {
    dbOutcome = runMutation(
      params.db,
      params.action,
      (env) => {
        const current = lookupMediaFile(env.db, params.numericId);
        if (!current) {
          abortWith('MEDIA_NOT_FOUND' as TCode, `Media #${params.numericId} does not exist.`, 'MEDIA_NOT_FOUND');
        }
        if (Number(current.revision) !== params.expectedRevision) {
          abortWith(
            'REVISION_CONFLICT' as TCode,
            `Media #${params.numericId} changed (expected revision ${params.expectedRevision}, current ${current.revision}); reload and retry.`,
            'REVISION_CONFLICT',
          );
        }
        const assertNoActiveLinkedTask = (): void => {
          const txActive = findActiveLinkedManifestTask(env.db, params.numericId);
          if (txActive) {
            abortWith(
              'IN_PROGRESS' as TCode,
              `Task #${txActive.id} currently freezes a manifest linked to media #${params.numericId}.`,
              'IN_PROGRESS',
            );
          }
        };
        return params.body(env, current, abortWith, assertNoActiveLinkedTask);
      },
      { now: params.now },
    );
  } catch (error) {
    dbOutcome = {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
      failures: [],
    };
  }

  if (dbOutcome.ok) return dbOutcome;

  const rollback = await moveFileNoOverwrite(params.movedPath, params.srcPath, params.fileOps);
  if (rollback.ok) {
    return {
      ok: false,
      code: txAbort ? (txAbort as { code: TCode }).code : params.fallbackCode,
      message: txAbort ? (txAbort as { message: string }).message : params.formatRollbackOk(dbOutcome.message),
      rollbackFailed: false,
    };
  }
  const rollbackErrMsg = rollback.error instanceof Error ? rollback.error.message : String(rollback.error);
  return {
    ok: false,
    code: params.fallbackCode,
    message: params.formatRollbackFailed(dbOutcome.message, rollbackErrMsg),
    rollbackFailed: true,
  };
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
  const req = validateMediaFileOpRequest(
    options,
    'Client must submit mediaId and targetSubdir, not raw uncPath or tempPath.',
  );
  if (!req.ok) return req;
  const { numericId, expectedRevision } = req;

  const rawStaging = typeof options?.stagingDir === 'string' ? options.stagingDir.trim() : '';
  if (!rawStaging) return fail('INVALID_INPUT', 'stagingDir is required to enforce the staging boundary.');
  const stagingNorm = normalizePath(rawStaging);
  if (!stagingNorm.ok) return fail('INVALID_INPUT', stagingNorm.message);

  if (typeof options.targetSubdir !== 'string') {
    return fail('INVALID_TARGET_SUBDIR', 'Target subdirectory must be a string.');
  }
  const subdirRes = normalizePath(options.targetSubdir.trim());
  if (!subdirRes.ok) {
    return fail(
      subdirRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_TARGET_SUBDIR',
      subdirRes.message,
    );
  }
  if (subdirRes.path.length === 0) {
    return fail('INVALID_TARGET_SUBDIR', 'Target subdirectory must be a non-empty folder path under the media root.');
  }
  if (subdirRes.path.startsWith('/') || /^[A-Za-z]:/.test(subdirRes.path)) {
    return fail(
      'PATH_TRAVERSAL_REJECTED',
      `Target subdirectory must be a relative path without leading slash or drive letter: ${options.targetSubdir}`,
    );
  }
  const subdirSegments = subdirRes.path.split('/');
  if (subdirSegments.some((seg) => seg.startsWith('.'))) {
    return fail(
      'PATH_TRAVERSAL_REJECTED',
      `Target subdirectory must not contain '.', '..', or hidden/'.trash' segments: ${options.targetSubdir}`,
    );
  }
  if (
    subdirSegments.some(
      (seg) => /[<>:"|?*]/.test(seg) || /[\u0000-\u001f\u007f]/.test(seg) || seg.endsWith('.'),
    )
  ) {
    return fail(
      'INVALID_TARGET_SUBDIR',
      `Target subdirectory contains invalid Windows folder characters or trailing dot: ${options.targetSubdir}`,
    );
  }
  const targetSubdir = subdirRes.path;

  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowFn = options.now ?? (() => new Date());

  const target = resolveMediaFileTarget(db, numericId, expectedRevision, options.roots);
  if (!target.ok) return target;
  const { row, canonicalRoot, srcPath, leafFilename } = target;

  const newRelRes = normalizePath(targetSubdir, leafFilename);
  if (!newRelRes.ok) {
    return fail(
      newRelRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      newRelRes.message,
    );
  }
  const newRelativePath = newRelRes.path;

  const destRes = normalizePath(canonicalRoot, targetSubdir, leafFilename);
  if (!destRes.ok) {
    return fail(
      destRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
      destRes.message,
    );
  }
  if (srcPath === destRes.path) {
    return fail('SAME_TARGET', `Media #${numericId} is already located at '${newRelativePath}'.`);
  }

  const stagingPrefix = stagingNorm.path.endsWith('/') ? stagingNorm.path : `${stagingNorm.path}/`;
  if (destRes.path === stagingNorm.path || destRes.path.startsWith(stagingPrefix)) {
    return fail('INVALID_TARGET_SUBDIR', 'Cannot move an indexed video into the staging temp directory.');
  }

  const collision = db
    .prepare('SELECT id FROM media_files WHERE root_id = ? AND id <> ? AND relative_path = ? LIMIT 1')
    .get(row.root_id, numericId, newRelativePath) as { id: number } | undefined;
  if (collision) {
    return fail('TARGET_EXISTS', `Target path '${newRelativePath}' is already indexed by media #${collision.id}.`);
  }

  const srcCheck = await verifySourceMediaFile(canonicalRoot, srcPath, row.relative_path, fileOps, false);
  if (!srcCheck.ok) return srcCheck;

  const destDirRes = normalizePath(canonicalRoot, targetSubdir);
  if (!destDirRes.ok) {
    return fail(
      destDirRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_TARGET_SUBDIR',
      destDirRes.message,
    );
  }
  const destDir = destDirRes.path;

  try {
    if (fileOps === defaultIngestionFileOps) {
      let stagingReal: string | null = null;
      try {
        stagingReal = await fsp.realpath(path.toNamespacedPath(stagingNorm.path));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      }
      if (stagingReal !== null) {
        const rootReal = await fsp.realpath(path.toNamespacedPath(canonicalRoot));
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
            return fail('INVALID_TARGET_SUBDIR', 'Cannot move an indexed video into the staging temp directory.');
          }
        }
      }
    }
    const destCheck = await ensureContainedDirectory(canonicalRoot, destDir, fileOps);
    if (!destCheck.ok) return fail(destCheck.code, destCheck.message);
    if (fileOps === defaultIngestionFileOps && (await isDirectoryInsideOrEqualRealpath(destDir, stagingNorm.path))) {
      return fail('INVALID_TARGET_SUBDIR', 'Cannot move an indexed video into the staging temp directory.');
    }
  } catch (err) {
    return fail(
      'MOVE_FAILED',
      `Failed to prepare destination directory '${targetSubdir}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const moveRes = await moveFileNoOverwrite(srcPath, destRes.path, fileOps);
  if (!moveRes.ok) {
    return moveRes.collision
      ? fail('TARGET_EXISTS', `Target file already exists on disk: ${newRelativePath}`)
      : fail(
          'MOVE_FAILED',
          `Failed to move file to '${newRelativePath}': ${moveRes.error instanceof Error ? moveRes.error.message : String(moveRes.error)}`,
        );
  }

  const outcome = await runMediaFileDbMutationWithRollback({
    db,
    action: 'media.move',
    numericId,
    expectedRevision,
    srcPath,
    movedPath: destRes.path,
    fileOps,
    now: nowFn,
    fallbackCode: 'MOVE_FAILED' as MoveMediaErrorCode,
    formatRollbackOk: (dbErr) => `Database update failed; rolled back file move to original location: ${dbErr}`,
    formatRollbackFailed: (dbErr, rollbackErr) =>
      `File moved to '${newRelativePath}', DB update failed (${dbErr}), and rollback failed (${rollbackErr}).`,
    body: (env, current, abortWith, assertNoActiveLinkedTask) => {
      const txCollision = env.db
        .prepare('SELECT id FROM media_files WHERE root_id = ? AND id <> ? AND relative_path = ? LIMIT 1')
        .get(current.root_id, numericId, newRelativePath) as { id: number } | undefined;
      if (txCollision) {
        abortWith(
          'TARGET_EXISTS',
          `Target path '${newRelativePath}' is already indexed by media #${txCollision.id}.`,
          'INVALID_INPUT',
        );
      }
      assertNoActiveLinkedTask();

      const updateInfo = env.db
        .prepare(
          `UPDATE media_files
           SET relative_path = ?, status = 'indexed', revision = revision + 1
           WHERE id = ? AND revision = ?`,
        )
        .run(newRelativePath, numericId, expectedRevision);
      if (updateInfo.changes !== 1) {
        abortWith('REVISION_CONFLICT', `Media #${numericId} changed concurrently; reload and retry.`, 'REVISION_CONFLICT');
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
  });

  if (!outcome.ok) return fail(outcome.code, outcome.message);

  return {
    ok: true,
    message: `Moved '${leafFilename}' to '${newRelativePath}'.`,
    mediaId: outcome.mediaId,
    rootId: outcome.rootId,
    previousRelativePath: outcome.previousRelativePath,
    relativePath: outcome.relativePath,
    revision: outcome.revision,
    mutationId: outcome.mutationId,
  };
}

function deleteMediaRecordInTx(
  db: DatabaseSync,
  numericId: number,
  expectedRevision: number,
  abortWith: TxAbortFn<DeleteMediaErrorCode>,
  assertNoActiveLinkedTask: () => void,
): { readonly deletedTagCount: number; readonly deletedManifestIds: number[] } {
  assertNoActiveLinkedTask();

  const deletedTagCount = Number(
    (db.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE media_id = ?').get(numericId) as { c: number }).c,
  );
  const deletedManifestIds = (
    db
      .prepare('SELECT id FROM ingestion_manifests WHERE indexed_media_id = ?')
      .all(numericId) as Array<{ id: number }>
  ).map((r) => Number(r.id));

  // Remove non-FK legacy_ids before cascading media_text_fields and deleting media_files.
  db
    .prepare(
      `DELETE FROM legacy_ids
       WHERE entity_type = 'text_field'
         AND entity_id IN (SELECT id FROM media_text_fields WHERE media_id = ?)`,
    )
    .run(numericId);
  db.prepare(`DELETE FROM legacy_ids WHERE entity_type = 'entry' AND entity_id = ?`).run(numericId);

  // Delete linked manifests so ON DELETE SET NULL never leaves orphan state='indexed' rows for Reconcile.
  db.prepare('DELETE FROM ingestion_manifests WHERE indexed_media_id = ?').run(numericId);

  const delInfo = db
    .prepare('DELETE FROM media_files WHERE id = ? AND revision = ?')
    .run(numericId, expectedRevision);
  if (delInfo.changes !== 1) {
    abortWith('REVISION_CONFLICT', `Media #${numericId} changed concurrently; reload and retry.`, 'REVISION_CONFLICT');
  }
  return { deletedTagCount, deletedManifestIds };
}

export async function softDeleteIndexedMediaFile(
  db: DatabaseSync,
  options: DeleteMediaInput & {
    readonly roots: readonly MediaRootConfig[];
    readonly fileOps?: IngestionFileOps | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<DeleteMediaResult> {
  const req = validateMediaFileOpRequest(
    options,
    'Client must submit mediaId and expectedRevision, not raw uncPath or tempPath.',
  );
  if (!req.ok) return req;
  const { numericId, expectedRevision } = req;

  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowFn = options.now ?? (() => new Date());

  const target = resolveMediaFileTarget(db, numericId, expectedRevision, options.roots);
  if (!target.ok) return target;
  const { row, canonicalRoot, srcPath, leafFilename } = target;

  const rootPrefix = canonicalRoot.endsWith('/') ? canonicalRoot : `${canonicalRoot}/`;
  const relFromRoot = srcPath.slice(rootPrefix.length);
  if (relFromRoot.split('/').some((seg) => seg.startsWith('.'))) {
    return fail('PATH_TRAVERSAL_REJECTED', `Refused to delete hidden or .trash path inside media root: ${row.relative_path}`);
  }

  if (options.purgeMissing === true) {
    if (fileOps === defaultIngestionFileOps) {
      try {
        const rootStat = await fsp.lstat(path.toNamespacedPath(canonicalRoot));
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          return fail('NAS_OFFLINE_OR_TIMEOUT', `Media root is unavailable or not a directory: ${canonicalRoot}`);
        }
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException)?.code ?? 'ERROR';
        return fail(
          'NAS_OFFLINE_OR_TIMEOUT',
          `Media root is unreachable (${errno}); refusing to purge missing record: ${canonicalRoot}`,
        );
      }
    } else if (!(await fileOps.exists(canonicalRoot))) {
      return fail(
        'NAS_OFFLINE_OR_TIMEOUT',
        `Media root is unreachable; refusing to purge missing record: ${canonicalRoot}`,
      );
    }

    const absenceCheck = await verifySourceMediaFile(canonicalRoot, srcPath, row.relative_path, fileOps, false);
    if (absenceCheck.ok) {
      return fail(
        'FILE_EXISTS_ON_DISK',
        'File exists on disk; use normal delete or recheck status instead of purging as missing.',
      );
    }
    if (absenceCheck.code === 'PATH_TRAVERSAL_REJECTED') {
      return absenceCheck;
    }

    const outcome = runMutation(
      db,
      'media.purge_missing',
      (env) => {
        const current = lookupMediaFile(env.db, numericId);
        if (!current) abort('MEDIA_NOT_FOUND', `Media #${numericId} does not exist.`);
        if (Number(current.revision) !== expectedRevision) {
          abort('REVISION_CONFLICT', `Media #${numericId} changed (expected revision ${expectedRevision}, current ${current.revision}); reload and retry.`);
        }
        const assertNoActiveLinkedTask = (): void => {
          const txActive = findActiveLinkedManifestTask(env.db, numericId);
          if (txActive) abort('IN_PROGRESS', `Task #${txActive.id} currently freezes a manifest linked to media #${numericId}.`);
        };
        const { deletedTagCount, deletedManifestIds } = deleteMediaRecordInTx(
          env.db,
          numericId,
          expectedRevision,
          (_code, message, mutationCode) => abort(mutationCode ?? 'INTERNAL_ERROR', message),
          assertNoActiveLinkedTask,
        );
        return {
          payload: {
            mediaId: numericId,
            rootId: current.root_id,
            filename: leafFilename,
            relativePath: current.relative_path,
            purgedMissing: true,
            deletedTagCount,
            deletedManifestIds,
          },
          result: {
            mediaId: String(numericId),
            deletedTagCount,
          },
        };
      },
      { now: nowFn },
    );

    if (!outcome.ok) {
      return fail(outcome.code as DeleteMediaErrorCode, outcome.message);
    }

    return {
      ok: true,
      message: `Removed missing catalog record for '${leafFilename}'.`,
      mediaId: outcome.mediaId,
      deletedTagCount: outcome.deletedTagCount,
      purgedMissing: true,
      mutationId: outcome.mutationId,
    };
  }

  const srcCheck = await verifySourceMediaFile(canonicalRoot, srcPath, row.relative_path, fileOps, true);
  if (!srcCheck.ok) return srcCheck;
  const actualSize = srcCheck.fileSize;

  const trashDirRes = normalizePath(canonicalRoot, '.trash');
  if (!trashDirRes.ok) return fail('TRASH_MOVE_FAILED', trashDirRes.message);
  const trashDir = trashDirRes.path;
  try {
    const trashCheck = await ensureContainedDirectory(canonicalRoot, trashDir, fileOps);
    if (!trashCheck.ok) return fail(trashCheck.code, trashCheck.message);
  } catch (err) {
    return fail('TRASH_MOVE_FAILED', `Failed to prepare .trash directory: ${err instanceof Error ? err.message : String(err)}`);
  }

  const stamp = nowFn().toISOString().replace(/[:.]/g, '-');

  let trashPath = '';
  let trashRelativePath = '';
  let moved = false;
  let lastMoveError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const trashName = buildSafeTrashFilename(leafFilename, stamp, crypto.randomBytes(4).toString('hex'));
    const trashPathRes = normalizePath(trashDir, trashName);
    if (!trashPathRes.ok) {
      lastMoveError = new Error(trashPathRes.message);
      break;
    }
    trashPath = trashPathRes.path;
    trashRelativePath = `.trash/${trashName}`;
    const moveRes = await moveFileNoOverwrite(srcPath, trashPath, fileOps);
    if (moveRes.ok) {
      moved = true;
      break;
    }
    lastMoveError = moveRes.error;
    if (!moveRes.collision) break;
  }
  if (!moved) {
    return fail(
      'TRASH_MOVE_FAILED',
      `Failed to move media file to .trash: ${lastMoveError instanceof Error ? lastMoveError.message : String(lastMoveError)}`,
    );
  }

  const outcome = await runMediaFileDbMutationWithRollback({
    db,
    action: 'media.soft_delete',
    numericId,
    expectedRevision,
    srcPath,
    movedPath: trashPath,
    fileOps,
    now: nowFn,
    fallbackCode: 'TRASH_MOVE_FAILED' as DeleteMediaErrorCode,
    formatRollbackOk: (dbErr) => `Database cleanup failed; rolled back file to original path: ${dbErr}`,
    formatRollbackFailed: (dbErr, rollbackErr) =>
      `File moved to ${trashRelativePath}, DB cleanup failed (${dbErr}), and rollback failed (${rollbackErr}).`,
    body: (env, current, abortWith, assertNoActiveLinkedTask) => {
      const { deletedTagCount, deletedManifestIds } = deleteMediaRecordInTx(
        env.db,
        numericId,
        expectedRevision,
        abortWith,
        assertNoActiveLinkedTask,
      );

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
  });

  if (!outcome.ok) {
    return outcome.rollbackFailed
      ? { ok: false, code: outcome.code, message: outcome.message, trashRelativePath, fileSize: actualSize }
      : fail(outcome.code, outcome.message);
  }

  return {
    ok: true,
    message: `Moved '${leafFilename}' to ${trashRelativePath} and removed catalog record.`,
    mediaId: outcome.mediaId,
    deletedTagCount: outcome.deletedTagCount,
    trashRelativePath: outcome.trashRelativePath,
    fileSize: outcome.fileSize,
    mutationId: outcome.mutationId,
  };
}
