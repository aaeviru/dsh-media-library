import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  checkExistingTarget,
  defaultIngestionFileOps,
  ensureContainedDirectory,
  moveFileNoOverwrite,
  moveToSafeTrash,
  verifyLocalFilesystemContainment,
  verifySourceFile,
  type IngestionFileOps,
} from '../fs-safe-ops.ts';
import { abort, runMutation } from '../mutations/transaction.ts';
import { resolveOrCreateCustomTag } from '../mutations/tag-write-helpers.ts';
import {
  normalizePath,
  normalizeRelativePath,
  resolveMediaRootPath,
  VIDEO_EXTENSIONS,
} from '../domain/paths.ts';
import { evaluateManifestPerformers } from '../performers/performer-service.ts';
import type {
  CommitIngestionResult,
  DeleteStagingFileInput,
  DeleteStagingFileResult,
  IngestionManifest,
  IngestionPhase,
  MediaRootConfig,
  ReconcileIngestionResult,
} from '../types.ts';
import {
  formatAutoDateSubdir,
  getIngestionManifestById,
  listIngestionManifests,
  mapManifestRow,
} from './manifest-store.ts';
import { findManifestTask } from './task-queue.ts';

function validateManifestPaths(
  manifest: IngestionManifest,
  stagingDir?: string,
  requireStagingDir = false,
): { readonly stagingDir: string | null } {
  const normTemp = normalizePath(manifest.tempPath);
  let resolvedStagingDir: string | null = null;
  if (requireStagingDir || stagingDir !== undefined) {
    const cleanStaging = stagingDir?.trim() ?? '';
    const normStaging = cleanStaging ? normalizePath(cleanStaging) : null;
    if (!normStaging || !normStaging.ok || !normStaging.path) {
      throw new Error(
        'PATH_TRAVERSAL_REJECTED: Host staging directory is not configured; refusing file operation. Configure stagingDir and rescan.',
      );
    }
    resolvedStagingDir = normStaging.path;
    const stagingPrefix = normStaging.path.endsWith('/') ? normStaging.path : `${normStaging.path}/`;
    if (
      !normTemp.ok ||
      !normTemp.path.startsWith(stagingPrefix) ||
      normTemp.path.length <= stagingPrefix.length ||
      !VIDEO_EXTENSIONS.has(path.posix.extname(normTemp.path).toLowerCase())
    ) {
      throw new Error(
        'PATH_TRAVERSAL_REJECTED: source must be a video inside the Host staging directory. Re-scan staging or update stagingDir before retrying.',
      );
    }
  }
  const normTarget = normalizePath(manifest.targetRelativePath);
  if (
    !normTarget.ok ||
    !normTemp.ok ||
    path.posix.basename(normTarget.path) !== manifest.filename ||
    path.posix.basename(normTemp.path) !== manifest.filename
  ) {
    throw new Error('PATH_TRAVERSAL_REJECTED: recorded source and destination filenames must match.');
  }
  return { stagingDir: resolvedStagingDir };
}

function indexManifestIntoDatabase(
  db: DatabaseSync,
  manifest: IngestionManifest,
  ts: string,
): number {
  const outcome = runMutation<{ mediaId: number }>(
    db,
    'ingestion_commit',
    (env) => {
      const conn = env.db;
      const existingMedia = conn
        .prepare(
          `SELECT id FROM media_files
           WHERE (root_id = ? AND relative_path = ?)
              OR (source_key IS NOT NULL AND source_key <> '' AND source_key = ?)
           LIMIT 1`,
        )
        .get(manifest.targetRootId, manifest.targetRelativePath, manifest.sourceId) as
        | { id: number }
        | undefined;

      let mediaId: number;
      if (existingMedia) {
        mediaId = Number(existingMedia.id);
      } else {
        const ext = path.extname(manifest.filename).toLowerCase().replace(/^\./, '');
        const info = conn
          .prepare(
            `INSERT INTO media_files (
              root_id, relative_path, filename, extension, title,
              catalog_number, catalog_source, media_date, date_source,
              added_at, file_size, file_mtime, status, source_key, revision
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'indexed', ?, 1)`,
          )
          .run(
            manifest.targetRootId,
            manifest.targetRelativePath,
            manifest.filename,
            ext,
            manifest.title,
            manifest.catalogNumber,
            manifest.catalogNumber ? 'filename' : null,
            manifest.mediaDate,
            manifest.mediaDate ? 'manual' : null,
            ts,
            manifest.fileSize,
            ts,
            manifest.checksumSha256 || manifest.sourceId,
          );
        mediaId = Number(info.lastInsertRowid);
      }

      const performerPreview = evaluateManifestPerformers(conn, manifest.id, { now: () => new Date(ts) });
      if (performerPreview.pendingReview.length) {
        throw new Error('PERFORMER_REVIEW_REQUIRED: performer tags changed during execution.');
      }
      const normalTagIds: number[] = [];
      for (const tagEntry of manifest.tags) {
        let resolvedTagId: number;
        if (tagEntry.tagId) {
          const activeTag = conn.prepare('SELECT id FROM tags WHERE id = ? AND archived_at IS NULL').get(tagEntry.tagId);
          if (!activeTag) abort('TAG_ARCHIVED', 'reviewed tag is no longer active.');
          resolvedTagId = tagEntry.tagId;
        } else {
          const createKind =
            tagEntry.kind === 'seller' || tagEntry.kind === 'studio' ? tagEntry.kind : 'custom';
          resolvedTagId = resolveOrCreateCustomTag(env, tagEntry.name, {
            strictLabel: false,
            createKind,
          }).tagId;
        }
        normalTagIds.push(resolvedTagId);
        conn
          .prepare(
            `INSERT OR IGNORE INTO media_tags (media_id, tag_id, source, created_at)
             VALUES (?, ?, 'ingestion', ?)`,
          )
          .run(mediaId, resolvedTagId, ts);
      }

      // Apply performer-alias associations (`Issue #8 B4` Option B):
      // - Auto-matched rules -> `source='performer-rule', confidence=1.0` (never overwriting `manual`).
      // - Human-resolved queue items -> `source='manual', confidence=NULL`.
      const autoPerformerTagIds: number[] = [];
      for (const entry of performerPreview.autoMatched) {
        autoPerformerTagIds.push(entry.tagId);
        conn
          .prepare(
            `INSERT OR IGNORE INTO media_tags (media_id, tag_id, source, confidence, created_at)
             VALUES (?, ?, 'performer-rule', 1.0, ?)`,
          )
          .run(mediaId, entry.tagId, ts);
      }
      const humanConfirmedPerformerTagIds: number[] = [];
      for (const entry of performerPreview.humanResolved) {
        humanConfirmedPerformerTagIds.push(entry.tagId);
        conn
          .prepare(
            `INSERT INTO media_tags (media_id, tag_id, source, confidence, created_at)
             VALUES (?, ?, 'manual', NULL, ?)
             ON CONFLICT(media_id, tag_id) DO UPDATE SET
               source = 'manual',
               confidence = NULL`,
          )
          .run(mediaId, entry.tagId, ts);
      }
      conn
        .prepare('UPDATE performer_review_queue SET media_id = ? WHERE manifest_id = ?')
        .run(mediaId, manifest.id);

      conn
        .prepare(
          `UPDATE ingestion_manifests
           SET state = 'indexed', indexed_media_id = ?, last_error = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(mediaId, ts, manifest.id);

      return {
        payload: {
          manifestId: manifest.id,
          sourceId: manifest.sourceId,
          targetRelativePath: manifest.targetRelativePath,
          normalTagIds,
          autoPerformerTagIds,
          humanConfirmedPerformerTagIds,
        },
        result: { mediaId },
      };
    },
    { now: () => new Date(ts) },
  );
  if (!outcome.ok) {
    throw new Error(`${outcome.code}: ${outcome.message}`);
  }
  return outcome.mediaId;
}

/**
 * Execute reviewed ingestion manifest (`B4`, `B5`):
 * `reviewed -> moving -> same-share rename (or EXDEV copy+sha256 fallback) -> SQLite index -> indexed`.
 */
export async function commitIngestionManifest(
  db: DatabaseSync,
  options: {
    readonly manifestId: number;
    readonly roots: readonly MediaRootConfig[];
    readonly stagingDir?: string | undefined;
    readonly targetSubdir?: string | undefined;
    readonly autoDateSubdir?: boolean | undefined;
    readonly onPhase?: ((phase: IngestionPhase) => void) | undefined;
    readonly fileOps?: IngestionFileOps | undefined;
    readonly allowCrossDeviceCopy?: boolean | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<CommitIngestionResult> {
  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowFn = options.now ?? (() => new Date());
  const nowDate = nowFn();
  const ts = nowDate.toISOString();

  let manifest = getIngestionManifestById(db, options.manifestId);
  if (!manifest) {
    return {
      ok: false,
      code: 'MANIFEST_NOT_FOUND',
      message: `Manifest #${options.manifestId} not found.`,
    };
  }

  if (manifest.state === 'indexed' && manifest.indexedMediaId !== null) {
    return {
      ok: true,
      idempotentReplay: true,
      mediaId: manifest.indexedMediaId,
      message: `Manifest #${manifest.id} already indexed as media #${manifest.indexedMediaId}.`,
      manifest,
    };
  }

  if (manifest.reviewDecision !== 'approved') {
    return {
      ok: false,
      code: 'REVIEW_REQUIRED',
      message: `Manifest #${manifest.id} requires human approval before moving or indexing.`,
      manifest,
    };
  }

  // Policy 1 (`Issue #8`): block commit while any performer on this manifest awaits human review.
  const performerPreview = evaluateManifestPerformers(db, manifest.id, { now: nowFn });
  if (performerPreview.pendingReview.length > 0) {
    const names = performerPreview.pendingReview.map((p) => p.rawName).join(', ');
    return {
      ok: false,
      code: 'PERFORMER_REVIEW_REQUIRED',
      message: `Manifest #${manifest.id} has ${performerPreview.pendingReview.length} unresolved performer(s): ${names}. Resolve or skip them before moving & indexing.`,
      manifest,
    };
  }

  // Issue #69 B3 Freeze Invariant:
  // Compute & solidify target_relative_path strictly BEFORE transitioning to 'moving' (only when state is 'reviewed').
  // Once in 'moving' or 'failed', preserve the frozen target_relative_path across retries/reconcile.
  let finalTargetRelativePath = manifest.targetRelativePath;
  if (
    manifest.state !== 'moving' &&
    manifest.state !== 'failed' &&
    (options.targetSubdir !== undefined || options.autoDateSubdir !== undefined)
  ) {
    const subdirRes = normalizeRelativePath((options.targetSubdir ?? '').trim(), {
      allowEmpty: true,
      label: 'Target subdirectory',
    });
    if (!subdirRes.ok) {
      const msg = subdirRes.message;
      db.prepare(`UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?`).run(msg, ts, manifest.id);
      return {
        ok: false,
        code: subdirRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
        message: msg,
        manifest: getIngestionManifestById(db, manifest.id),
      };
    }
    const computedRes = (options.autoDateSubdir ?? true)
      ? normalizePath(subdirRes.path, formatAutoDateSubdir(manifest.mediaDate, nowDate), manifest.filename)
      : normalizePath(subdirRes.path, manifest.filename);
    if (!computedRes.ok || !computedRes.path) {
      const msg = computedRes.ok ? 'Relative target path must be non-empty.' : computedRes.message;
      db.prepare(`UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?`).run(msg, ts, manifest.id);
      return {
        ok: false,
        code: computedRes.ok
          ? 'INVALID_RELATIVE_PATH'
          : computedRes.code === 'PATH_TRAVERSAL_REJECTED'
            ? 'PATH_TRAVERSAL_REJECTED'
            : 'INVALID_RELATIVE_PATH',
        message: msg,
        manifest: getIngestionManifestById(db, manifest.id),
      };
    }
    finalTargetRelativePath = computedRes.path;
  }

  const rootResolved = resolveMediaRootPath({
    roots: options.roots,
    rootId: manifest.targetRootId,
    relativePath: finalTargetRelativePath,
  });
  if (!rootResolved.ok) {
    // Pre-move validation failure: record last_error without entering 'moving'/'failed'
    // so fixing configuration or media_date can recompute target_relative_path cleanly.
    db.prepare(`UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?`).run(
      rootResolved.message,
      ts,
      manifest.id,
    );
    return {
      ok: false,
      code: rootResolved.code,
      message: rootResolved.message,
      manifest: getIngestionManifestById(db, manifest.id),
    };
  }
  const canonicalRoot = rootResolved.canonicalRoot;
  const resolvedDestPath = rootResolved.path;

  if (finalTargetRelativePath !== manifest.targetRelativePath) {
    db.prepare(`UPDATE ingestion_manifests SET target_relative_path = ?, updated_at = ? WHERE id = ?`).run(
      finalTargetRelativePath,
      ts,
      manifest.id,
    );
    manifest = getIngestionManifestById(db, manifest.id) ?? manifest;
  }

  const preExisting = db
    .prepare('SELECT id FROM media_files WHERE (root_id = ? AND relative_path = ?) OR source_key = ? LIMIT 1')
    .get(manifest.targetRootId, manifest.targetRelativePath, manifest.sourceId) as { id: number } | undefined;
  if (preExisting) {
    const mediaId = Number(preExisting.id);
    db.prepare(
      `UPDATE ingestion_manifests
       SET state = 'indexed', indexed_media_id = ?, last_error = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(mediaId, ts, manifest.id);
    return {
      ok: true,
      idempotentReplay: true,
      mediaId,
      message: `Already indexed as media #${mediaId}; skipped duplicate move/index.`,
      manifest: getIngestionManifestById(db, manifest.id),
    };
  }

  db.prepare(`UPDATE ingestion_manifests SET state = 'moving', updated_at = ? WHERE id = ?`).run(ts, manifest.id);

  const destPath = resolvedDestPath;
  let usedCopyFallback = false;
  try {
    const validatedPaths = validateManifestPaths(manifest, options.stagingDir, true);
    const validatedStagingDir = validatedPaths.stagingDir!;
    options.onPhase?.('validation');
    const destAlreadyPresent = (await fileOps.exists(destPath)) && (await fileOps.statSize(destPath)) === manifest.fileSize;
    if (!destAlreadyPresent) {
      const srcCheck = await verifySourceFile(
        validatedStagingDir,
        manifest.tempPath,
        `Staging file missing: ${manifest.tempPath}`,
        fileOps,
        true,
      );
      if (!srcCheck.ok) {
        if (srcCheck.code === 'FILE_NOT_FOUND') {
          throw new Error(`Staging file missing: ${manifest.tempPath}`);
        }
        throw new Error(`${srcCheck.code}: ${srcCheck.message}`);
      }
      if (await fileOps.exists(destPath)) {
        throw new Error(`Destination exists with different size: ${destPath}`);
      }
      if (srcCheck.fileSize !== manifest.fileSize) {
        throw new Error('Staging file size changed since review.');
      }
      const destDir = destPath.slice(0, destPath.lastIndexOf('/'));
      const dirCheck = await ensureContainedDirectory(canonicalRoot, destDir, fileOps);
      if (!dirCheck.ok) {
        throw new Error(`${dirCheck.code}: ${dirCheck.message}`);
      }

      // Attempt collision-safe move without claiming how the SMB server implements rename.
      options.onPhase?.('rename');
      const moveRes = await moveFileNoOverwrite(manifest.tempPath, destPath, fileOps);
      if (!moveRes.ok) {
        if (moveRes.collision) {
          throw new Error(`Destination already exists: ${destPath}`);
        }
        const errno = (moveRes.error as NodeJS.ErrnoException)?.code;
        if (errno !== 'EXDEV') {
          throw moveRes.error;
        }
        if (!options.allowCrossDeviceCopy) {
          throw new Error(
            'Cross-device copy is disabled. Keep the source and enable Host allowCrossDeviceCopy only if copying is intended.',
          );
        }
        // Cross-volume fallback: compute SHA-256, copy (COPYFILE_EXCL), verify size + SHA-256, then remove source after DB commit.
        usedCopyFallback = true;
        options.onPhase?.('hash');
        const srcHash = await fileOps.sha256(manifest.tempPath);
        options.onPhase?.('copy');
        await fileOps.copyFile(manifest.tempPath, destPath);
        options.onPhase?.('hash');
        const copiedSize = await fileOps.statSize(destPath);
        const copiedHash = await fileOps.sha256(destPath);
        if (copiedSize !== manifest.fileSize || copiedHash !== srcHash) {
          throw new Error(
            `CHECKSUM_MISMATCH: expected ${srcHash} (${manifest.fileSize}B), got ${copiedHash} (${copiedSize}B)`,
          );
        }
        db.prepare(`UPDATE ingestion_manifests SET checksum_sha256 = ? WHERE id = ?`).run(srcHash, manifest.id);
      }

      options.onPhase?.('validation');
      if (fileOps === defaultIngestionFileOps) {
        const destVerify = await verifyLocalFilesystemContainment(canonicalRoot, destPath, true);
        if (!destVerify.ok || (destVerify.fileSize ?? (await fileOps.statSize(destPath))) !== manifest.fileSize) {
          throw new Error(`Destination verification failed after move: ${destPath}`);
        }
      } else if (!(await fileOps.exists(destPath)) || (await fileOps.statSize(destPath)) !== manifest.fileSize) {
        throw new Error(`Destination verification failed after move: ${destPath}`);
      }
    } else {
      if (fileOps === defaultIngestionFileOps) {
        const destVerify = await verifyLocalFilesystemContainment(canonicalRoot, destPath, true);
        if (!destVerify.ok) {
          throw new Error(`${destVerify.code}: ${destVerify.message}`);
        }
      }
      if (await fileOps.exists(manifest.tempPath)) {
        const srcCheck = await verifySourceFile(
          validatedStagingDir,
          manifest.tempPath,
          `Staging file missing: ${manifest.tempPath}`,
          fileOps,
          false,
        );
        if (!srcCheck.ok) {
          throw new Error(`${srcCheck.code}: ${srcCheck.message}`);
        }
        options.onPhase?.('quick_check');
        await checkExistingTarget(fileOps, manifest.tempPath, destPath, manifest.fileSize);
        usedCopyFallback = true;
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.startsWith('CHECKSUM_MISMATCH') ? 'CHECKSUM_MISMATCH' : 'MOVE_FAILED';
    db.prepare(`UPDATE ingestion_manifests SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?`).run(
      msg,
      nowFn().toISOString(),
      manifest.id,
    );
    return {
      ok: false,
      code,
      message: msg,
      manifest: getIngestionManifestById(db, manifest.id),
    };
  }

  let mediaId: number;
  try {
    options.onPhase?.('index');
    const freshManifest = getIngestionManifestById(db, manifest.id)!;
    mediaId = indexManifestIntoDatabase(db, freshManifest, nowFn().toISOString());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare(`UPDATE ingestion_manifests SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?`).run(
      msg,
      nowFn().toISOString(),
      manifest.id,
    );
    return {
      ok: false,
      code: 'INDEX_FAILED',
      message: msg,
      manifest: getIngestionManifestById(db, manifest.id),
    };
  }

  let warning: string | null = null;
  if (usedCopyFallback) {
    options.onPhase?.('cleanup');
    try {
      validateManifestPaths(manifest, options.stagingDir, true);
      if (await fileOps.exists(manifest.tempPath)) await fileOps.removeFile(manifest.tempPath);
    } catch (rmErr) {
      warning = `copied-not-deleted: indexed media #${mediaId}, but failed to remove temp file (${rmErr instanceof Error ? rmErr.message : String(rmErr)})`;
      db.prepare(`UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?`).run(
        warning,
        nowFn().toISOString(),
        manifest.id,
      );
    }
  }

  return {
    ok: true,
    idempotentReplay: false,
    mediaId,
    warning,
    message: `Ingested media #${mediaId} to ${manifest.targetRelativePath}.`,
    manifest: getIngestionManifestById(db, manifest.id),
  };
}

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
        const destExists = await fileOps.exists(destPath);
        if (m.state === 'indexed' && m.indexedMediaId !== null && !destExists) {
          db.prepare(`UPDATE media_files SET status = 'missing' WHERE id = ?`).run(m.indexedMediaId);
          db.prepare(`UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?`).run(
            'INDEXED_BUT_MISSING: destination missing.',
            nowFn().toISOString(),
            m.id,
          );
          indexedButMissingMarked += 1;
          continue;
        }
        validateManifestPaths(m, options.stagingDir, true);
        if (!destExists || (await fileOps.statSize(destPath)) !== m.fileSize) {
          throw new Error('Destination missing or size mismatched; recovery remains unresolved.');
        }
        const sourceExists = await fileOps.exists(m.tempPath);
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
          db.prepare(`UPDATE ingestion_manifests SET last_error = NULL, updated_at = ? WHERE id = ?`).run(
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
  const normStaging = normalizePath(rawStaging);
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
    const normTemp = normalizePath(manifestFromId.tempPath);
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
    const joined = normalizePath(stagingDir, options.relativePath);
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
      const normM = normalizePath(m.tempPath);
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
    const mediaAbs = normalizePath(row.canonical_unc_root.trim(), row.relative_path);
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
