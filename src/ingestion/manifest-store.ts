import crypto from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { defaultIngestionFileOps, type IngestionFileOps } from '../fs-safe-ops.ts';
import { extractCatalogNumber, extractIsoDate, parseIsoYearMonth } from '../domain/catalog-codes.ts';
import {
  applyMetadataTagRules,
  isTagBlacklisted,
  type MetadataTagRules,
} from '../domain/metadata-tag-rules.ts';
import { normalizeLabel } from '../mutations/transaction.ts';
import { VALID_TAG_KINDS } from '../mutations/tag-groups.ts';
import { findActiveTagByNameOrAlias } from '../mutations/tag-write-helpers.ts';
import { normalizePath } from '../domain/paths.ts';
import { evaluateManifestPerformers, normalizePerformerName } from '../performers/performer-service.ts';
import type {
  FetchedMetadataCandidate,
  IngestionManifest,
  IngestionManifestTag,
  IngestionReviewDecision,
  IngestionState,
  MediaRootConfig,
  ReviewIngestionInput,
  ReviewIngestionResult,
  TagKind,
} from '../types.ts';
import { resolveStructuredWriterKind } from './providers/shared.ts';
import { type MetadataFetcher, parseFc2Code, resolveMetadataLookupRoute } from './metadata-fetcher.ts';
import { findManifestTask } from './task-queue.ts';

export const VIDEO_EXTENSIONS = new Set(['.avi', '.mkv', '.mp4', '.mov', '.wmv', '.m4v', '.ts']);

export function formatAutoDateSubdir(mediaDate: string | null | undefined, now: Date): string {
  const parsed = parseIsoYearMonth(mediaDate);
  return parsed
    ? `${parsed.year}/${parsed.month}`
    : `${String(now.getFullYear()).padStart(4, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function deduplicateManifestTags(tags: readonly IngestionManifestTag[]): IngestionManifestTag[] {
  const seenTagIds = new Set<number>();
  const seenNames = new Set<string>();
  const result: IngestionManifestTag[] = [];
  for (const tag of tags) {
    const trimmed = tag.name.trim();
    const norm = normalizeLabel(trimmed);
    if (!norm) continue;
    const validKind = tag.kind && VALID_TAG_KINDS.has(tag.kind) ? tag.kind : undefined;
    if (tag.tagId !== undefined) {
      if (seenTagIds.has(tag.tagId) || seenNames.has(norm)) continue;
      seenTagIds.add(tag.tagId);
      seenNames.add(norm);
      result.push(validKind ? { tagId: tag.tagId, name: trimmed, kind: validKind } : { tagId: tag.tagId, name: trimmed });
    } else {
      if (seenNames.has(norm)) continue;
      seenNames.add(norm);
      result.push(validKind ? { name: trimmed, kind: validKind } : { name: trimmed });
    }
  }
  return result;
}

export function mapManifestRow(row: Record<string, unknown>): IngestionManifest {
  let tags: IngestionManifestTag[] = [];
  try {
    const parsed = JSON.parse(String(row.tags_json ?? '[]'));
    if (Array.isArray(parsed)) {
      const rawTags = parsed
        .filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object' && typeof (t as { name?: unknown }).name === 'string'))
        .map((t) => {
          const kind =
            typeof t.kind === 'string' && VALID_TAG_KINDS.has(t.kind as TagKind)
              ? (t.kind as TagKind)
              : undefined;
          return {
            tagId: typeof t.tagId === 'number' ? Number(t.tagId) : undefined,
            name: String(t.name),
            ...(kind ? { kind } : {}),
          };
        });
      tags = deduplicateManifestTags(rawTags);
    }
  } catch {
    tags = [];
  }

  let actresses: string[] = [];
  try {
    const parsedActresses = JSON.parse(String(row.actresses_json ?? '[]'));
    if (Array.isArray(parsedActresses)) {
      actresses = parsedActresses.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    }
  } catch {
    actresses = [];
  }

  return {
    id: Number(row.id),
    sourceId: String(row.source_id),
    tempPath: String(row.temp_path),
    targetRootId: String(row.target_root_id),
    targetRelativePath: String(row.target_relative_path),
    filename: String(row.filename),
    title: row.title !== null && row.title !== undefined ? String(row.title) : null,
    catalogNumber: row.catalog_number !== null && row.catalog_number !== undefined ? String(row.catalog_number) : null,
    mediaDate: row.media_date !== null && row.media_date !== undefined ? String(row.media_date) : null,
    actresses,
    tags,
    metadataSource: row.metadata_source !== null && row.metadata_source !== undefined ? String(row.metadata_source) : null,
    checksumSha256: String(row.checksum_sha256),
    fileSize: Number(row.file_size),
    state: String(row.state) as IngestionState,
    reviewDecision: String(row.review_decision) as IngestionReviewDecision,
    lastError: row.last_error !== null && row.last_error !== undefined ? String(row.last_error) : null,
    indexedMediaId: row.indexed_media_id !== null && row.indexed_media_id !== undefined ? Number(row.indexed_media_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function getIngestionManifestById(db: DatabaseSync, manifestId: number): IngestionManifest | null {
  const row = db.prepare('SELECT * FROM ingestion_manifests WHERE id = ?').get(manifestId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapManifestRow(row) : null;
}

export function listIngestionManifests(
  db: DatabaseSync,
  options?: { readonly state?: IngestionState | undefined; readonly limit?: number | undefined },
): IngestionManifest[] {
  const limit = Math.min(Math.max(Number(options?.limit ?? 100), 1), 500);
  const rows = options?.state
    ? (db
        .prepare('SELECT * FROM ingestion_manifests WHERE state = ? ORDER BY updated_at DESC, id DESC LIMIT ?')
        .all(options.state, limit) as Array<Record<string, unknown>>)
    : (db
        .prepare('SELECT * FROM ingestion_manifests ORDER BY updated_at DESC, id DESC LIMIT ?')
        .all(limit) as Array<Record<string, unknown>>);
  return rows.map(mapManifestRow);
}

export function listFrozenIngestionManifests(db: DatabaseSync): IngestionManifest[] {
  const rows = db
    .prepare(
      `SELECT m.* FROM ingestion_manifests m WHERE EXISTS (
    SELECT 1 FROM ingestion_tasks t WHERE t.status = 'running' AND
    (t.target_key = 'manifest:' || m.id OR (t.op = 'reconcile' AND m.state IN ('moving', 'failed', 'indexed'))))`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapManifestRow);
}

/**
 * Lazily persist an `ingestion_manifests` row only when the user actually acts on a staged file
 * (fetch metadata or review/approve), using lightweight path + size identity.
 */
export async function ensureManifestForStagingFile(
  db: DatabaseSync,
  options: {
    readonly tempPath?: string | undefined;
    readonly relativePath?: string | undefined;
    readonly targetRootId: string;
    readonly targetSubdir: string;
    readonly autoDateSubdir?: boolean | undefined;
    readonly roots: readonly MediaRootConfig[];
    readonly stagingDir?: string | undefined;
    readonly fileOps?: IngestionFileOps | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<IngestionManifest> {
  const fileOps = options.fileOps ?? defaultIngestionFileOps;
  const nowDate = (options.now ?? (() => new Date()))();
  const now = nowDate.toISOString();

  const cleanStaging = options.stagingDir?.trim() ?? '';
  const normStaging = cleanStaging ? normalizePath(cleanStaging) : null;
  if (!normStaging || !normStaging.ok || !normStaging.path) {
    throw new Error('PATH_TRAVERSAL_REJECTED: Host staging directory is not configured; configure stagingDir and rescan.');
  }
  const stagingPrefix = normStaging.path.endsWith('/') ? normStaging.path : `${normStaging.path}/`;

  let tempPath: string;
  if (options.relativePath !== undefined) {
    if (!options.relativePath.trim()) {
      throw new Error(`PATH_TRAVERSAL_REJECTED: Rejected staging relative path '${options.relativePath}': must be a relative video file inside stagingDir.`);
    }
    const joined = normalizePath(normStaging.path, options.relativePath);
    if (
      !joined.ok ||
      !joined.path.startsWith(stagingPrefix) ||
      joined.path.length <= stagingPrefix.length ||
      !VIDEO_EXTENSIONS.has(path.posix.extname(joined.path).toLowerCase())
    ) {
      throw new Error(`PATH_TRAVERSAL_REJECTED: Rejected staging relative path '${options.relativePath}': must be a relative video file inside stagingDir.`);
    }
    tempPath = joined.path;
  } else if (options.tempPath) {
    const normTemp = normalizePath(options.tempPath);
    if (
      !normTemp.ok ||
      !normTemp.path.startsWith(stagingPrefix) ||
      normTemp.path.length <= stagingPrefix.length ||
      !VIDEO_EXTENSIONS.has(path.posix.extname(normTemp.path).toLowerCase())
    ) {
      throw new Error('PATH_TRAVERSAL_REJECTED: source must be a video inside the Host staging directory. Re-scan staging or update stagingDir before retrying.');
    }
    tempPath = normTemp.path;
  } else {
    throw new Error('PATH_TRAVERSAL_REJECTED: Either relativePath or Host-resolved tempPath is required.');
  }
  const filename = path.posix.basename(tempPath);
  const subdirRes = normalizePath(options.targetSubdir.trim());
  if (!subdirRes.ok || subdirRes.path.startsWith('/') || /^[A-Za-z]:/.test(subdirRes.path)) {
    throw new Error(subdirRes.ok ? `Target subdirectory must be a relative path: ${options.targetSubdir}` : subdirRes.message);
  }
  const cleanSubdir = subdirRes.path;
  const autoDateSubdir = options.autoDateSubdir ?? true;
  const inferredDate = extractIsoDate(filename);
  const targetRelRes = autoDateSubdir
    ? normalizePath(cleanSubdir, formatAutoDateSubdir(inferredDate, nowDate), filename)
    : normalizePath(cleanSubdir, filename);
  if (!targetRelRes.ok || !targetRelRes.path) {
    throw new Error(targetRelRes.ok ? 'Relative target path must be non-empty.' : targetRelRes.message);
  }
  const targetRel = targetRelRes.path;

  const activeRoot = options.roots.find((r) => r.rootId === options.targetRootId);
  if (!activeRoot) {
    throw new Error(`Unknown media root ID: ${options.targetRootId}`);
  }
  if (!activeRoot.enabled) {
    throw new Error(`Media root '${options.targetRootId}' (${activeRoot.label}) is currently disabled.`);
  }
  const normRoot = normalizePath(activeRoot.canonicalUncRoot.trim());
  if (!normRoot.ok || !normRoot.path.startsWith('//')) {
    throw new Error(normRoot.ok ? `Root path must start with a UNC prefix: ${activeRoot.canonicalUncRoot}` : normRoot.message);
  }
  const check = normalizePath(normRoot.path, targetRel);
  if (!check.ok) {
    throw new Error(check.message);
  }

  db.prepare(
    `INSERT OR IGNORE INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(activeRoot.rootId, activeRoot.label, normRoot.path, activeRoot.enabled ? 1 : 0, now);

  if (!(await fileOps.exists(tempPath))) {
    throw new Error(`Staging file not found: ${tempPath}`);
  }
  const fileSize = await fileOps.statSize(tempPath);
  const sourceId = `staging:${targetRel}:${fileSize}`;

  // B1: Match existing unindexed manifest by exact temp_path first.
  // Only fall back to filename/source_id rebinding when the previously bound temp_path no longer exists on disk
  // (i.e. moved to a new stagingDir per Issue #45), so a live sibling in another subfolder is never stolen.
  let existingUnindexed = db
    .prepare(
      `SELECT * FROM ingestion_manifests
       WHERE state <> 'indexed' AND temp_path = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
    )
    .get(tempPath) as Record<string, unknown> | undefined;

  if (!existingUnindexed) {
    const candidates = db
      .prepare(
        `SELECT * FROM ingestion_manifests
         WHERE state <> 'indexed' AND (filename = ? OR source_id = ?)
         ORDER BY CASE WHEN filename = ? THEN 0 ELSE 1 END, updated_at DESC, id DESC`,
      )
      .all(filename, sourceId, filename) as Array<Record<string, unknown>>;
    for (const row of candidates) {
      const candidate = mapManifestRow(row);
      if (!(await fileOps.exists(candidate.tempPath))) {
        existingUnindexed = row;
        break;
      }
    }
  }

  if (existingUnindexed) {
    const mapped = mapManifestRow(existingUnindexed);
    const pathFrozen = mapped.state === 'moving' || mapped.state === 'failed';
    let effectiveTargetRel = mapped.targetRelativePath;
    if (!pathFrozen) {
      const nextTargetRes = autoDateSubdir
        ? normalizePath(cleanSubdir, formatAutoDateSubdir(mapped.mediaDate ?? inferredDate, nowDate), filename)
        : normalizePath(cleanSubdir, filename);
      if (nextTargetRes.ok) {
        effectiveTargetRel = nextTargetRes.path;
      }
    }
    const effectiveSourceId = `staging:${effectiveTargetRel}:${fileSize}`;
    const normMappedTemp = normalizePath(mapped.tempPath);
    const mappedTempNorm = normMappedTemp.ok ? normMappedTemp.path : mapped.tempPath;
    const tempChanged = mappedTempNorm !== tempPath;
    const targetChanged =
      mapped.targetRootId !== options.targetRootId ||
      mapped.targetRelativePath !== effectiveTargetRel ||
      mapped.fileSize !== fileSize ||
      mapped.sourceId !== effectiveSourceId;
    if ((tempChanged || targetChanged) && !findManifestTask(db, mapped.id)) {
      const nextState: IngestionState =
        tempChanged && mapped.state === 'failed'
          ? mapped.reviewDecision === 'approved'
            ? 'reviewed'
            : 'planned'
          : mapped.state;
      const nextError = tempChanged && mapped.state === 'failed' ? null : mapped.lastError;
      const sourceIdConflict = db
        .prepare('SELECT id FROM ingestion_manifests WHERE source_id = ? AND id <> ? LIMIT 1')
        .get(effectiveSourceId, mapped.id) as { id: number } | undefined;
      const safeSourceId = sourceIdConflict ? `${effectiveSourceId}#${mapped.id}` : effectiveSourceId;
      const updateInfo = db
        .prepare(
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
         WHERE id = ? AND temp_path = ?`,
        )
        .run(
          safeSourceId,
          tempPath,
          options.targetRootId,
          effectiveTargetRel,
          filename,
          fileSize,
          nextState,
          nextError,
          now,
          mapped.id,
          mapped.tempPath,
        );
      if (updateInfo.changes === 1) {
        return getIngestionManifestById(db, mapped.id)!;
      }
      // Concurrent caller already rebound this stale manifest to another live file; fall through to insert a fresh row.
    } else {
      return mapped;
    }
  }

  const existingIndexed = db
    .prepare('SELECT * FROM ingestion_manifests WHERE temp_path = ? LIMIT 1')
    .get(tempPath) as Record<string, unknown> | undefined;
  if (existingIndexed) {
    return mapManifestRow(existingIndexed);
  }

  const existingSourceId = db
    .prepare('SELECT id FROM ingestion_manifests WHERE source_id = ? LIMIT 1')
    .get(sourceId) as { id: number } | undefined;
  const insertSourceId = existingSourceId ? `${sourceId}#${crypto.randomBytes(4).toString('hex')}` : sourceId;

  const ext = path.extname(filename);
  const fc2 = parseFc2Code(path.basename(filename, ext));
  const catalogNumber = fc2?.code ?? extractCatalogNumber(filename);

  const info = db
    .prepare(
      `INSERT INTO ingestion_manifests (
        source_id, temp_path, target_root_id, target_relative_path, filename,
        title, catalog_number, media_date, tags_json, metadata_source,
        checksum_sha256, file_size, state, review_decision, last_error,
        indexed_media_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, '[]', NULL, '', ?, 'planned', 'pending', NULL, NULL, ?, ?)`,
    )
    .run(insertSourceId, tempPath, options.targetRootId, targetRel, filename, catalogNumber, inferredDate, fileSize, now, now);

  return getIngestionManifestById(db, Number(info.lastInsertRowid))!;
}

/**
 * Fetch candidate metadata & tags from `FC2CMADB` / `FC2PPVDB` (for `FC2-PPV-*`) or `av-wiki.net`
 * (for standard maker product codes) for a staged file or manifest (`Issue #7 B3` / `Issue #67 B4`).
 */
export async function fetchMetadataForManifest(
  db: DatabaseSync,
  manifestId: number,
  fetcher: MetadataFetcher,
  now: () => Date = () => new Date(),
  tagRules?: MetadataTagRules,
): Promise<FetchedMetadataCandidate> {
  const manifest = getIngestionManifestById(db, manifestId);
  if (!manifest) {
    return {
      ok: false,
      provider: null,
      category: 'client_error',
      reason: `Manifest #${manifestId} not found.`,
      sourceUrl: '',
      title: null,
      writer: null,
      actresses: [],
      mediaDate: null,
      candidateTags: [],
      manifest: null,
    };
  }

  const catalogRoute = resolveMetadataLookupRoute(manifest.catalogNumber);
  const filenameRoute = resolveMetadataLookupRoute(manifest.filename);
  const route =
    catalogRoute?.kind === 'avwiki' &&
    !catalogRoute.parsed.partSuffix &&
    filenameRoute?.kind === 'avwiki' &&
    filenameRoute.parsed.baseCode === catalogRoute.parsed.baseCode &&
    (filenameRoute.parsed.letterSuffix ?? '') === (catalogRoute.parsed.letterSuffix ?? '') &&
    filenameRoute.parsed.partSuffix
      ? filenameRoute
      : (catalogRoute ?? filenameRoute);

  if (!route) {
    return {
      ok: false,
      provider: null,
      category: 'no_code',
      reason: 'No supported FC2-PPV or standard product code found in filename or catalogNumber.',
      sourceUrl: '',
      title: manifest.title,
      writer: null,
      actresses: [],
      mediaDate: manifest.mediaDate,
      candidateTags: [],
      manifest,
    };
  }

  const lookup = await fetcher.lookupByText(route.parsed.code);
  if (!lookup.metadata) {
    return {
      ok: false,
      provider: null,
      category: lookup.category,
      reason: lookup.reason,
      sourceUrl: lookup.sourceUrl,
      title: manifest.title,
      writer: null,
      actresses: [],
      mediaDate: manifest.mediaDate,
      candidateTags: [],
      manifest,
    };
  }

  const meta = lookup.metadata;
  const appliedTagRules = applyMetadataTagRules(meta.candidateTags, meta.provider, tagRules);
  const actressNormSet = new Set(meta.actresses.map((a) => normalizePerformerName(a)).filter(Boolean));
  const mergedActresses = [...new Set([...manifest.actresses, ...meta.actresses].map((a) => a.trim()).filter(Boolean))];
  const mergedTagNames = new Map<string, { tag: IngestionManifestTag; rank: number; order: number }>();
  const seenResolvedTagIds = new Set<number>();
  let order = 0;
  const rankForTag = (name: string): number => {
    const norm = normalizeLabel(name);
    if (!norm) return 2;
    const direct = db
      .prepare('SELECT 1 FROM tags WHERE normalized_name = ? AND archived_at IS NULL LIMIT 1')
      .get(norm);
    if (direct) return 0;
    const viaAlias = db
      .prepare(
        `SELECT 1
         FROM tag_aliases ta
         JOIN tags tg ON tg.id = ta.tag_id
         WHERE ta.normalized_alias = ? AND tg.archived_at IS NULL
         LIMIT 1`,
      )
      .get(norm);
    return viaAlias ? 1 : 2;
  };
  const writerKind = resolveStructuredWriterKind(meta.provider);
  const writerNorm = writerKind && meta.writer ? normalizeLabel(meta.writer) : '';
  for (const t of manifest.tags) {
    const norm = normalizeLabel(t.name);
    if (!norm) continue;
    const existingTag =
      t.tagId !== undefined
        ? (db.prepare('SELECT id, name, kind FROM tags WHERE id = ? AND archived_at IS NULL LIMIT 1').get(t.tagId) as
            | { id: number; name: string; kind: string }
            | undefined)
        : findActiveTagByNameOrAlias(db, norm);
    const resolved: IngestionManifestTag = existingTag
      ? {
          tagId: Number(existingTag.id),
          name: String(existingTag.name),
          kind: String(existingTag.kind || 'custom') as TagKind,
        }
      : t;
    if (resolved.tagId !== undefined) {
      if (seenResolvedTagIds.has(resolved.tagId)) continue;
      seenResolvedTagIds.add(resolved.tagId);
    }
    const canonicalNorm = normalizeLabel(resolved.name);
    if (mergedTagNames.has(canonicalNorm)) continue;
    mergedTagNames.set(canonicalNorm, { tag: resolved, rank: rankForTag(t.name), order: order++ });
  }
  for (const name of appliedTagRules.filteredRemoteTags) {
    // Route fetched performers through `performer_aliases` + `performer_review_queue` instead of auto-creating normal tags.
    if (actressNormSet.has(normalizePerformerName(name))) continue;
    const norm = normalizeLabel(name);
    if (!norm || mergedTagNames.has(norm)) continue;
    const existingTag = findActiveTagByNameOrAlias(db, norm);
    if (existingTag && isTagBlacklisted(existingTag.name, tagRules)) continue;
    if (existingTag && seenResolvedTagIds.has(existingTag.id)) continue;
    const structuredKind = !existingTag && writerKind && norm === writerNorm ? writerKind : undefined;
    const resolved: IngestionManifestTag = existingTag
      ? { tagId: existingTag.id, name: existingTag.name, kind: existingTag.kind }
      : structuredKind
        ? { name, kind: structuredKind }
        : { name };
    const canonicalNorm = normalizeLabel(resolved.name);
    if (mergedTagNames.has(canonicalNorm)) continue;
    if (resolved.tagId !== undefined) {
      seenResolvedTagIds.add(resolved.tagId);
    }
    mergedTagNames.set(canonicalNorm, {
      tag: resolved,
      rank: existingTag ? (normalizeLabel(existingTag.name) === norm ? 0 : 1) : 2,
      order: order++,
    });
  }
  for (const name of appliedTagRules.defaultTags) {
    const norm = normalizeLabel(name);
    if (!norm || mergedTagNames.has(norm)) continue;
    const existingTag = findActiveTagByNameOrAlias(db, norm);
    if (existingTag && seenResolvedTagIds.has(existingTag.id)) continue;
    const resolved: IngestionManifestTag = existingTag
      ? { tagId: existingTag.id, name: existingTag.name, kind: existingTag.kind }
      : { name };
    const canonicalNorm = normalizeLabel(resolved.name);
    if (mergedTagNames.has(canonicalNorm)) continue;
    if (resolved.tagId !== undefined) {
      seenResolvedTagIds.add(resolved.tagId);
    }
    mergedTagNames.set(canonicalNorm, {
      tag: resolved,
      rank: existingTag ? (normalizeLabel(existingTag.name) === norm ? 0 : 1) : 2,
      order: order++,
    });
  }
  const sortedMergedTags = deduplicateManifestTags(
    [...mergedTagNames.values()]
      .sort((a, b) => a.rank - b.rank || a.order - b.order)
      .map((entry) => entry.tag),
  );

  const ts = now().toISOString();
  db.prepare(
    `UPDATE ingestion_manifests
     SET title = COALESCE(NULLIF(?, ''), title),
         media_date = COALESCE(NULLIF(?, ''), media_date),
         actresses_json = ?,
         tags_json = ?,
         metadata_source = ?,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    meta.title,
    meta.mediaDate ?? '',
    JSON.stringify(mergedActresses),
    JSON.stringify(sortedMergedTags),
    meta.sourceUrl,
    ts,
    manifest.id,
  );

  // Immediately evaluate performer aliases so review queue items are ready for human review (`Issue #8 B1`).
  evaluateManifestPerformers(db, manifest.id, { now });

  return {
    ok: true,
    provider: meta.provider,
    category: 'ok',
    reason: '',
    sourceUrl: meta.sourceUrl,
    title: meta.title,
    writer: meta.writer || null,
    actresses: meta.actresses,
    mediaDate: meta.mediaDate,
    candidateTags: appliedTagRules.effectiveTags,
    manifest: getIngestionManifestById(db, manifest.id),
  };
}

/**
 * Record human-review decision and confirmed tags (`B4`).
 */
export function reviewIngestionManifest(
  db: DatabaseSync,
  input: ReviewIngestionInput & { readonly manifestId: number },
  now: () => Date = () => new Date(),
  targetOptions?: {
    readonly targetSubdir?: string | undefined;
    readonly autoDateSubdir?: boolean | undefined;
    readonly roots?: readonly MediaRootConfig[] | undefined;
  },
): ReviewIngestionResult {
  const manifest = getIngestionManifestById(db, input.manifestId);
  if (!manifest) {
    return { ok: false, code: 'MANIFEST_NOT_FOUND', message: `Manifest #${input.manifestId} not found.` };
  }
  if (manifest.state === 'indexed') {
    return { ok: true, manifest };
  }

  const priorKindByNorm = new Map<string, TagKind>();
  for (const existingManifestTag of manifest.tags) {
    if (existingManifestTag.kind) {
      const norm = normalizeLabel(existingManifestTag.name);
      if (norm) priorKindByNorm.set(norm, existingManifestTag.kind);
    }
  }
  for (const hint of input.newTagKinds ?? []) {
    const norm = normalizeLabel(hint.name);
    if (norm && VALID_TAG_KINDS.has(hint.kind)) priorKindByNorm.set(norm, hint.kind);
  }

  const tagMap = new Map<string, IngestionManifestTag>();
  const seenTagIds = new Set<number>();
  for (const id of input.tagIds ?? []) {
    const row = db
      .prepare('SELECT id, name, kind, archived_at FROM tags WHERE id = ?')
      .get(id) as { id: number; name: string; kind: string; archived_at: string | null } | undefined;
    if (!row) {
      return { ok: false, code: 'TAG_NOT_FOUND', message: `Tag #${id} not found.` };
    }
    if (row.archived_at !== null) {
      return { ok: false, code: 'TAG_ARCHIVED', message: `Tag #${id} (${row.name}) is archived.` };
    }
    const tagId = Number(row.id);
    if (seenTagIds.has(tagId)) continue;
    seenTagIds.add(tagId);
    tagMap.set(normalizeLabel(String(row.name)), {
      tagId,
      name: String(row.name),
      kind: String(row.kind || 'custom') as TagKind,
    });
  }

  for (const rawName of input.newTagNames ?? []) {
    const trimmed = rawName.trim();
    const norm = normalizeLabel(trimmed);
    if (!norm) continue;
    if (tagMap.has(norm)) continue;
    const existing = db
      .prepare('SELECT id, name, kind, archived_at FROM tags WHERE normalized_name = ?')
      .get(norm) as { id: number; name: string; kind: string; archived_at: string | null } | undefined;
    if (existing && existing.archived_at === null) {
      const tagId = Number(existing.id);
      if (seenTagIds.has(tagId)) continue;
      seenTagIds.add(tagId);
      tagMap.set(normalizeLabel(String(existing.name)), {
        tagId,
        name: String(existing.name),
        kind: String(existing.kind || 'custom') as TagKind,
      });
    } else if (existing && existing.archived_at !== null) {
      return { ok: false, code: 'TAG_ARCHIVED', message: `Tag "${existing.name}" is archived.` };
    } else {
      const viaAlias = findActiveTagByNameOrAlias(db, norm);
      if (viaAlias) {
        if (seenTagIds.has(viaAlias.id)) continue;
        seenTagIds.add(viaAlias.id);
        tagMap.set(normalizeLabel(viaAlias.name), {
          tagId: viaAlias.id,
          name: viaAlias.name,
          kind: viaAlias.kind,
        });
      } else {
        const hintedKind = priorKindByNorm.get(norm);
        tagMap.set(
          norm,
          hintedKind === 'seller' || hintedKind === 'studio'
            ? { name: trimmed, kind: hintedKind }
            : { name: trimmed },
        );
      }
    }
  }

  const nowDate = now();
  const ts = nowDate.toISOString();
  const nextTitle = input.title !== undefined ? input.title.trim() || null : manifest.title;
  const nextCatalog = input.catalogNumber !== undefined ? input.catalogNumber.trim() || null : manifest.catalogNumber;
  const nextDate = input.mediaDate !== undefined ? input.mediaDate.trim() || null : manifest.mediaDate;

  // Issue #69 B3 Freeze Invariant:
  // Once a manifest has entered 'moving' or 'failed', keep both its frozen state (on re-approval)
  // and its frozen target_relative_path so a retry/reconcile across month rollover never recalculates it.
  const pathFrozen = manifest.state === 'moving' || manifest.state === 'failed';
  const nextState: IngestionState = pathFrozen
    ? manifest.state
    : input.decision === 'approved'
      ? 'reviewed'
      : 'planned';

  let nextTargetRelativePath = manifest.targetRelativePath;
  if (
    !pathFrozen &&
    targetOptions &&
    (targetOptions.targetSubdir !== undefined || targetOptions.autoDateSubdir !== undefined)
  ) {
    if (!targetOptions.roots) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: 'Host roots allowlist is required when recomputing target_relative_path during review.',
      };
    }
    const subdirRes = normalizePath((targetOptions.targetSubdir ?? '').trim());
    if (!subdirRes.ok || subdirRes.path.startsWith('/') || /^[A-Za-z]:/.test(subdirRes.path)) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: subdirRes.ok
          ? `INVALID_PATH: Target subdirectory must be a relative path: ${targetOptions.targetSubdir}`
          : `${subdirRes.code}: ${subdirRes.message}`,
      };
    }
    const computedRes = (targetOptions.autoDateSubdir ?? true)
      ? normalizePath(subdirRes.path, formatAutoDateSubdir(nextDate, nowDate), manifest.filename)
      : normalizePath(subdirRes.path, manifest.filename);
    if (!computedRes.ok || !computedRes.path) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: computedRes.ok ? 'INVALID_RELATIVE_PATH: Relative target path must be non-empty.' : `${computedRes.code}: ${computedRes.message}`,
      };
    }
    const rootConfig = targetOptions.roots.find((r) => r.rootId === manifest.targetRootId);
    if (!rootConfig) {
      return { ok: false, code: 'INVALID_INPUT', message: `UNMAPPED_ROOT: Unknown media root ID: ${manifest.targetRootId}` };
    }
    if (!rootConfig.enabled) {
      return { ok: false, code: 'INVALID_INPUT', message: `DISABLED_ROOT: Media root '${manifest.targetRootId}' (${rootConfig.label}) is currently disabled.` };
    }
    const normRoot = normalizePath(rootConfig.canonicalUncRoot.trim());
    if (!normRoot.ok || !normRoot.path.startsWith('//')) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: normRoot.ok ? `INVALID_UNC_ROOT: Root path must start with a UNC prefix: ${rootConfig.canonicalUncRoot}` : `INVALID_UNC_ROOT: ${normRoot.message}`,
      };
    }
    const check = normalizePath(normRoot.path, computedRes.path);
    if (!check.ok) {
      return { ok: false, code: 'INVALID_INPUT', message: `${check.code}: ${check.message}` };
    }
    nextTargetRelativePath = computedRes.path;
  }

  db.prepare(
    `UPDATE ingestion_manifests
     SET title = ?,
         catalog_number = ?,
         media_date = ?,
         target_relative_path = ?,
         tags_json = ?,
         review_decision = ?,
         state = ?,
         last_error = NULL,
         updated_at = ?
     WHERE id = ?`,
  ).run(
    nextTitle,
    nextCatalog,
    nextDate,
    nextTargetRelativePath,
    JSON.stringify([...tagMap.values()]),
    input.decision,
    nextState,
    ts,
    manifest.id,
  );

  return { ok: true, manifest: getIngestionManifestById(db, manifest.id) };
}
