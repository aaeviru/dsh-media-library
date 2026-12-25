import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  normalizeAbsolutePath,
  normalizeRelativePath,
  resolveMediaRootPath,
  VIDEO_EXTENSIONS,
} from '../domain/paths.ts';
import {
  checkExistingTarget,
  defaultIngestionFileOps,
  ensureContainedDirectory,
  inspectContainedFile,
  moveFileNoOverwrite,
  verifySourceFile,
  type IngestionFileOps,
} from '../fs-safe-ops.ts';
import {
  attachHumanConfirmedPerformerTag,
  resolveOrCreateCustomTag,
} from '../mutations/tag-write-helpers.ts';
import { abort, runMutation } from '../mutations/transaction.ts';
import { evaluateManifestPerformers } from '../performers/index.ts';
import type {
  CommitIngestionResult,
  IngestionManifest,
  IngestionPhase,
  MediaRootConfig,
} from '../types.ts';
import {
  computeIngestionTargetPath,
  getIngestionManifestById,
} from './manifest-store.ts';

export function validateManifestPaths(
  manifest: IngestionManifest,
  stagingDir?: string,
  requireStagingDir = false,
): { readonly stagingDir: string | null } {
  const normTemp = normalizeAbsolutePath(manifest.tempPath);
  let resolvedStagingDir: string | null = null;
  if (requireStagingDir || stagingDir !== undefined) {
    const cleanStaging = stagingDir?.trim() ?? '';
    const normStaging = cleanStaging ? normalizeAbsolutePath(cleanStaging) : null;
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
  const normTarget = normalizeRelativePath(manifest.targetRelativePath);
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

export function indexManifestIntoDatabase(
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
      // - Human-resolved queue items -> `source='manual', confidence=NULL` (promoting any prior automatic link).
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
        attachHumanConfirmedPerformerTag(env, mediaId, entry.tagId);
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
    const computedRes = computeIngestionTargetPath({
      targetSubdir: options.targetSubdir,
      autoDateSubdir: options.autoDateSubdir,
      mediaDate: manifest.mediaDate,
      filename: manifest.filename,
      now: nowDate,
    });
    if (!computedRes.ok) {
      db.prepare('UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?').run(
        computedRes.message,
        ts,
        manifest.id,
      );
      return {
        ok: false,
        code: computedRes.code === 'PATH_TRAVERSAL_REJECTED' ? 'PATH_TRAVERSAL_REJECTED' : 'INVALID_RELATIVE_PATH',
        message: computedRes.message,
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
    db.prepare('UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?').run(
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
    db.prepare('UPDATE ingestion_manifests SET target_relative_path = ?, updated_at = ? WHERE id = ?').run(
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
    const destInspect = await inspectContainedFile(canonicalRoot, destPath, fileOps, true);
    if (!destInspect.ok) {
      throw new Error(`${destInspect.code}: ${destInspect.message}`);
    }
    const destAlreadyPresent = destInspect.present && destInspect.fileSize === manifest.fileSize;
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
      if (destInspect.present) {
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
        db.prepare('UPDATE ingestion_manifests SET checksum_sha256 = ? WHERE id = ?').run(srcHash, manifest.id);
      }

      options.onPhase?.('validation');
      const postDest = await inspectContainedFile(canonicalRoot, destPath, fileOps, true);
      if (!postDest.ok || !postDest.present || postDest.fileSize !== manifest.fileSize) {
        throw new Error(`Destination verification failed after move: ${destPath}`);
      }
    } else {
      const srcInspect = await inspectContainedFile(validatedStagingDir, manifest.tempPath, fileOps, false);
      if (!srcInspect.ok) {
        throw new Error(`${srcInspect.code}: ${srcInspect.message}`);
      }
      if (srcInspect.present) {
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
      db.prepare('UPDATE ingestion_manifests SET last_error = ?, updated_at = ? WHERE id = ?').run(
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
