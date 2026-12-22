import fsp from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { defaultIngestionFileOps, type IngestionFileOps } from '../fs-safe-ops.ts';
import { extractCatalogNumber, extractIsoDate } from '../domain/catalog-codes.ts';
import { normalizePath } from '../domain/paths.ts';
import type {
  IngestionManifest,
  IngestionState,
  MediaRootConfig,
  ScanStagingResult,
  StagingFileItem,
} from '../types.ts';
import {
  formatAutoDateSubdir,
  getIngestionManifestById,
  listFrozenIngestionManifests,
  listIngestionManifests,
  VIDEO_EXTENSIONS,
} from './manifest-store.ts';
import { parseFc2Code } from './metadata-fetcher.ts';

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`STAGING_UNREACHABLE_OR_TIMEOUT: ${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function walkStagingVideosAsync(
  dir: string,
  relPrefix: string,
  targetSubdir: string,
  autoDateSubdir: boolean,
  nowDate: Date,
  acc: Array<{
    filename: string;
    relativePath: string;
    tempPath: string;
    targetRelativePath: string;
    fileSize: number;
    mtimeIso: string;
    catalogNumber: string | null;
  }>,
): Promise<void> {
  const entries = await fsp.readdir(path.toNamespacedPath(dir), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPathRes = normalizePath(dir, entry.name);
    if (!fullPathRes.ok) continue;
    const fullPath = fullPathRes.path;
    const nextRelRes = normalizePath(relPrefix, entry.name);
    if (!nextRelRes.ok) continue;
    const rel = nextRelRes.path;
    if (entry.isDirectory()) {
      await walkStagingVideosAsync(fullPath, rel, targetSubdir, autoDateSubdir, nowDate, acc);
    } else if (entry.isFile()) {
      const ext = path.posix.extname(entry.name).toLowerCase();
      if (!VIDEO_EXTENSIONS.has(ext)) continue;
      const stat = await fsp.stat(path.toNamespacedPath(fullPath));
      const inferredDate = extractIsoDate(entry.name);
      const targetRelRes = autoDateSubdir
        ? normalizePath(targetSubdir, formatAutoDateSubdir(inferredDate, nowDate), entry.name)
        : normalizePath(targetSubdir, entry.name);
      if (!targetRelRes.ok) continue;
      const fc2 = parseFc2Code(path.posix.basename(entry.name, ext));
      const cat = fc2?.code ?? extractCatalogNumber(entry.name);
      acc.push({
        filename: entry.name,
        relativePath: rel,
        tempPath: fullPath,
        targetRelativePath: targetRelRes.path,
        fileSize: stat.size,
        mtimeIso: stat.mtime.toISOString(),
        catalogNumber: cat,
      });
    }
  }
}

/**
 * Pure async dry-run directory scan: reads ONLY directory entries and file `stat` (`size`/`mtime`),
 * never reads video file bytes and never writes to SQLite.
 */
export async function previewStagingPlan(options: {
  readonly stagingDir: string;
  readonly targetRootId: string;
  readonly targetSubdir: string;
  readonly autoDateSubdir?: boolean | undefined;
  readonly roots: readonly MediaRootConfig[];
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
}): Promise<{
  readonly ok: boolean;
  readonly files: readonly StagingFileItem[];
  readonly targetRelativePaths: readonly string[];
  readonly error?: string | undefined;
}> {
  const rawStaging = options.stagingDir.trim();
  if (!rawStaging) {
    return { ok: false, files: [], targetRelativePaths: [], error: 'Staging directory is not configured.' };
  }
  const normStaging = normalizePath(rawStaging);
  if (!normStaging.ok || !normStaging.path) {
    return { ok: false, files: [], targetRelativePaths: [], error: normStaging.ok ? 'Staging directory is not configured.' : normStaging.message };
  }
  const stagingDir = normStaging.path;

  const subdirRes = normalizePath(options.targetSubdir.trim());
  if (!subdirRes.ok || subdirRes.path.startsWith('/') || /^[A-Za-z]:/.test(subdirRes.path)) {
    return {
      ok: false,
      files: [],
      targetRelativePaths: [],
      error: subdirRes.ok ? `Target subdirectory must be a relative path: ${options.targetSubdir}` : subdirRes.message,
    };
  }
  const cleanSubdir = subdirRes.path;
  const autoDateSubdir = options.autoDateSubdir ?? true;
  const nowDate = (options.now ?? (() => new Date()))();
  const timeoutMs = options.timeoutMs ?? 5000;

  try {
    const stat = await withTimeout(fsp.stat(path.toNamespacedPath(stagingDir)), timeoutMs, `stat(${stagingDir})`);
    if (!stat.isDirectory()) {
      return { ok: false, files: [], targetRelativePaths: [], error: `Staging path is not a directory: ${stagingDir}` };
    }

    const rawFiles: Array<{
      filename: string;
      relativePath: string;
      tempPath: string;
      targetRelativePath: string;
      fileSize: number;
      mtimeIso: string;
      catalogNumber: string | null;
    }> = [];
    await withTimeout(
      walkStagingVideosAsync(stagingDir, '', cleanSubdir, autoDateSubdir, nowDate, rawFiles),
      timeoutMs,
      `readdir(${stagingDir})`,
    );

    const rootConfig = options.roots.find((r) => r.rootId === options.targetRootId);
    const normRoot = rootConfig?.enabled ? normalizePath(rootConfig.canonicalUncRoot.trim()) : null;

    const targetRelativePaths: string[] = [];
    for (const f of rawFiles) {
      if (!rootConfig) {
        return { ok: false, files: [], targetRelativePaths: [], error: `Unknown media root ID: ${options.targetRootId}` };
      }
      if (!rootConfig.enabled) {
        return { ok: false, files: [], targetRelativePaths: [], error: `Media root '${options.targetRootId}' (${rootConfig.label}) is currently disabled.` };
      }
      if (!normRoot || !normRoot.ok || !normRoot.path.startsWith('//')) {
        return { ok: false, files: [], targetRelativePaths: [], error: normRoot && !normRoot.ok ? normRoot.message : `Root path must start with a UNC prefix: ${rootConfig.canonicalUncRoot}` };
      }
      const check = normalizePath(normRoot.path, f.targetRelativePath);
      if (!check.ok || !f.targetRelativePath) {
        return { ok: false, files: [], targetRelativePaths: [], error: check.ok ? 'Relative media path must be non-empty.' : check.message };
      }
      targetRelativePaths.push(f.targetRelativePath);
    }

    const files: StagingFileItem[] = rawFiles.map((f) => ({
      ...f,
      manifestId: null,
      state: null,
      reviewDecision: null,
    }));
    return { ok: true, files, targetRelativePaths };
  } catch (err) {
    return {
      ok: false,
      files: [],
      targetRelativePaths: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Scan `stagingDir` asynchronously without reading file content or writing `planned` rows to SQLite.
 * Joins discovered files in-memory against existing persisted manifests.
 */
export async function scanStagingDirectory(
  db: DatabaseSync,
  options: {
    readonly stagingDir: string;
    readonly targetRootId: string;
    readonly targetSubdir: string;
    readonly autoDateSubdir?: boolean | undefined;
    readonly roots: readonly MediaRootConfig[];
    readonly timeoutMs?: number | undefined;
    readonly fileOps?: IngestionFileOps | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<ScanStagingResult> {
  const started = Date.now();
  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowDate = (options.now ?? (() => new Date()))();
  const nowIso = nowDate.toISOString();
  const subdirRes = normalizePath(options.targetSubdir.trim());
  const cleanSubdir =
    subdirRes.ok && !subdirRes.path.startsWith('/') && !/^[A-Za-z]:/.test(subdirRes.path)
      ? subdirRes.path
      : options.targetSubdir.trim();
  const autoDateSubdir = options.autoDateSubdir ?? true;

  // Step 1: Pure async filesystem scan (never pre-read DB snapshot before SMB/FS I/O).
  const preview = await previewStagingPlan({ ...options, autoDateSubdir, now: () => nowDate });
  if (!preview.ok) {
    return {
      ok: false,
      stagingDir: options.stagingDir,
      targetRootId: options.targetRootId,
      targetSubdir: cleanSubdir,
      autoDateSubdir,
      elapsedMs: Date.now() - started,
      files: [],
      manifests: listIngestionManifests(db),
      error: preview.error,
    };
  }

  // Step 2: Async NAS destination existence probe for unmatched approved moving/failed recovery candidates.
  // Only records explicitly confirmed absent (`false`) may be deleted in Step 3.
  const scannedFilenameKeys = new Set(preview.files.map((f) => f.filename));
  const scannedTempPaths = new Set(preview.files.map((f) => f.tempPath));
  const probeFrozenIds = new Set(listFrozenIngestionManifests(db).map((m) => m.id));
  const confirmedDestMissing = new Set<number>();
  for (const m of listIngestionManifests(db)) {
    if (m.state === 'indexed' || probeFrozenIds.has(m.id)) continue;
    const normMTemp = normalizePath(m.tempPath);
    const mTempKey = normMTemp.ok ? normMTemp.path : m.tempPath;
    if (scannedTempPaths.has(mTempKey) || scannedFilenameKeys.has(m.filename)) continue;
    if (m.reviewDecision === 'approved' && (m.state === 'moving' || m.state === 'failed')) {
      const rootConfig = options.roots.find((r) => r.rootId === m.targetRootId);
      if (!rootConfig || !rootConfig.enabled) continue;
      const normRoot = normalizePath(rootConfig.canonicalUncRoot.trim());
      if (!normRoot.ok || !normRoot.path.startsWith('//') || !m.targetRelativePath.trim()) continue;
      const resolution = normalizePath(normRoot.path, m.targetRelativePath);
      if (!resolution.ok) continue;
      try {
        const exists = await fileOps.exists(resolution.path);
        if (!exists) {
          confirmedDestMissing.add(m.id);
        }
      } catch {
        // Transient destination probe error: keep recovery candidate.
      }
    }
  }

  // Step 3: Single synchronous BEGIN IMMEDIATE transaction (zero awaits inside) so concurrent
  // commit/reconcile/review/fetch writes cannot interleave with manifest rebinding or stale cleanup.
  const files: StagingFileItem[] = [];
  let manifests: IngestionManifest[] = [];
  db.exec('BEGIN IMMEDIATE;');
  try {
    const currentManifests = listIngestionManifests(db);
    const frozenIds = new Set(listFrozenIngestionManifests(db).map((m) => m.id));
    const unindexedByTempPath = new Map<string, IngestionManifest>();
    const unindexedByFilename = new Map<string, IngestionManifest>();
    for (const m of currentManifests) {
      if (m.state === 'indexed') continue;
      const normMTemp = normalizePath(m.tempPath);
      const tempKey = normMTemp.ok ? normMTemp.path : m.tempPath;
      if (!unindexedByTempPath.has(tempKey)) {
        unindexedByTempPath.set(tempKey, m);
      }
      const key = m.filename;
      if (!unindexedByFilename.has(key)) {
        unindexedByFilename.set(key, m);
      }
    }

    const matchedManifestIds = new Set<number>();
    for (const f of preview.files) {
      const tempKey = f.tempPath;
      const filenameKey = f.filename;
      let existing = unindexedByTempPath.get(tempKey);
      if (existing && matchedManifestIds.has(existing.id)) {
        existing = undefined;
      }
      if (!existing) {
        const byName = unindexedByFilename.get(filenameKey);
        const normByNameTemp = byName ? normalizePath(byName.tempPath) : null;
        const byNameTempKey = normByNameTemp?.ok ? normByNameTemp.path : byName?.tempPath ?? '';
        // Only rebind by filename if not already claimed and no other scanned file owns its exact tempPath.
        if (byName && !matchedManifestIds.has(byName.id) && !scannedTempPaths.has(byNameTempKey)) {
          existing = byName;
        }
      }
      if (existing) {
        matchedManifestIds.add(existing.id);
        // Issue #69 B3 Freeze Invariant: once a manifest has entered 'moving' or 'failed',
        // never recalculate its persisted target_relative_path on rescan.
        const pathFrozen = existing.state === 'moving' || existing.state === 'failed';
        let effectiveTargetRel = existing.targetRelativePath;
        if (!pathFrozen) {
          const targetRelRes = autoDateSubdir
            ? normalizePath(cleanSubdir, formatAutoDateSubdir(existing.mediaDate ?? extractIsoDate(f.filename), nowDate), f.filename)
            : normalizePath(cleanSubdir, f.filename);
          if (targetRelRes.ok) {
            effectiveTargetRel = targetRelRes.path;
          }
        }
        const nextSourceId = `staging:${effectiveTargetRel}:${f.fileSize}`;
        const normExistingTemp = normalizePath(existing.tempPath);
        const existingTempNorm = normExistingTemp.ok ? normExistingTemp.path : existing.tempPath;
        const tempChanged = existingTempNorm !== f.tempPath;
        const targetChanged =
          existing.targetRootId !== options.targetRootId ||
          existing.targetRelativePath !== effectiveTargetRel ||
          existing.fileSize !== f.fileSize ||
          existing.sourceId !== nextSourceId;

        if (!frozenIds.has(existing.id) && existing.state !== 'moving' && (tempChanged || targetChanged)) {
          const nextState: IngestionState =
            tempChanged && existing.state === 'failed'
              ? existing.reviewDecision === 'approved'
                ? 'reviewed'
                : 'planned'
              : existing.state;
          const nextError = tempChanged && existing.state === 'failed' ? null : existing.lastError;
          const sourceIdConflict = db
            .prepare('SELECT id FROM ingestion_manifests WHERE source_id = ? AND id <> ? LIMIT 1')
            .get(nextSourceId, existing.id) as { id: number } | undefined;
          const safeSourceId = sourceIdConflict ? `${nextSourceId}#${existing.id}` : nextSourceId;

          db.prepare(
            `UPDATE ingestion_manifests
             SET source_id = ?,
                 temp_path = ?,
                 target_root_id = ?,
                 target_relative_path = ?,
                 filename = ?,
                 file_size = ?,
                 state = ?,
                 last_error = ?,
                 updated_at = ?
             WHERE id = ?`,
          ).run(
            safeSourceId,
            f.tempPath,
            options.targetRootId,
            effectiveTargetRel,
            f.filename,
            f.fileSize,
            nextState,
            nextError,
            nowIso,
            existing.id,
          );
          existing = getIngestionManifestById(db, existing.id) ?? existing;
          unindexedByFilename.set(filenameKey, existing);
        }
      }

      files.push({
        ...f,
        targetRelativePath: existing ? existing.targetRelativePath : f.targetRelativePath,
        manifestId: existing?.id ?? null,
        state: existing?.state ?? null,
        reviewDecision: existing?.reviewDecision ?? null,
      });
    }

    // Stale unindexed cleanup: preserve indexed, running/frozen manifests, and any moving or
    // approved+failed manifest unless Step 2 explicitly confirmed its NAS destination is absent.
    for (const m of currentManifests) {
      if (m.state === 'indexed' || frozenIds.has(m.id)) continue;
      if (matchedManifestIds.has(m.id) || scannedFilenameKeys.has(m.filename)) continue;
      const needsConfirmedMissing =
        m.state === 'moving' || (m.reviewDecision === 'approved' && m.state === 'failed');
      if (needsConfirmedMissing && !confirmedDestMissing.has(m.id)) {
        continue;
      }
      db.prepare('DELETE FROM ingestion_manifests WHERE id = ?').run(m.id);
    }

    manifests = listIngestionManifests(db);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  const normOutStaging = normalizePath(options.stagingDir.trim());
  return {
    ok: true,
    stagingDir: normOutStaging.ok ? normOutStaging.path : options.stagingDir,
    targetRootId: options.targetRootId,
    targetSubdir: cleanSubdir,
    autoDateSubdir,
    elapsedMs: Date.now() - started,
    files,
    manifests,
  };
}
