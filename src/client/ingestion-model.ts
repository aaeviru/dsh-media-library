import { parseIsoYearMonth } from '../domain/catalog-codes.ts';
import { joinRelativePath } from '../domain/paths.ts';
import type {
  IngestionManifest,
  IngestionTask,
  ManifestPerformerPreview,
  PerformerAliasRecord,
  PerformerReviewItem,
  StagingFileItem,
} from '../types.ts';
import { resolveDraftTagPills } from './tag-draft-preview.ts';

export interface DraftFields {
  title: string;
  mediaDate: string;
  tagsText: string;
}

export interface UnifiedStagingEntry {
  readonly key: string;
  readonly filename: string;
  readonly relativePath: string;
  readonly tempPath: string;
  readonly targetRelativePath: string;
  readonly catalogNumber: string | null;
  readonly fileSize: number;
  readonly manifest: IngestionManifest | null;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function findFrozenManifests(
  manifests: readonly IngestionManifest[],
  tasks: readonly IngestionTask[],
): IngestionManifest[] {
  return manifests.filter((m) =>
    tasks.some(
      (task) =>
        task.status === 'running' &&
        (task.targetKey === `manifest:${m.id}` ||
          (task.op === 'reconcile' && ['moving', 'failed', 'indexed'].includes(m.state))),
    ),
  );
}

/**
 * Pairs scanned staging files with their active manifests without assigning the same manifest
 * to two distinct files, and appends any in-flight frozen manifests not currently in staging.
 */
export function reconcileStagingEntries(
  stagedFiles: readonly StagingFileItem[],
  manifests: readonly IngestionManifest[],
  frozenManifests: readonly IngestionManifest[],
): UnifiedStagingEntry[] {
  const byManifestId = new Map<number, IngestionManifest>();
  const unindexedByFilename = new Map<string, IngestionManifest>();
  for (const m of manifests) {
    byManifestId.set(m.id, m);
    if (m.state !== 'indexed' && !unindexedByFilename.has(m.filename)) {
      unindexedByFilename.set(m.filename, m);
    }
  }

  const stagedTempPaths = new Set(stagedFiles.map((f) => f.tempPath));
  const claimedManifestIds = new Set<number>();
  const list: UnifiedStagingEntry[] = [];

  for (const file of stagedFiles) {
    let matched: IngestionManifest | null = null;
    if (file.manifestId !== null && !claimedManifestIds.has(file.manifestId)) {
      matched = byManifestId.get(file.manifestId) ?? null;
    }
    if (!matched) {
      matched =
        manifests.find(
          (m) => !claimedManifestIds.has(m.id) && m.tempPath === file.tempPath,
        ) ?? null;
    }
    if (!matched) {
      const byName = unindexedByFilename.get(file.filename);
      if (byName && !claimedManifestIds.has(byName.id) && !stagedTempPaths.has(byName.tempPath)) {
        matched = byName;
      }
    }
    if (matched) {
      claimedManifestIds.add(matched.id);
    }
    list.push({
      key: matched ? `m:${matched.id}` : `f:${file.tempPath}`,
      filename: file.filename,
      relativePath: file.relativePath,
      tempPath: file.tempPath,
      targetRelativePath: matched?.targetRelativePath ?? file.targetRelativePath,
      catalogNumber: matched?.catalogNumber ?? file.catalogNumber,
      fileSize: file.fileSize,
      manifest: matched,
    });
  }

  for (const m of frozenManifests) {
    if (!list.some((entry) => entry.manifest?.id === m.id)) {
      list.push({
        key: `m:${m.id}`,
        filename: m.filename,
        relativePath: m.filename,
        tempPath: m.tempPath,
        targetRelativePath: m.targetRelativePath,
        catalogNumber: m.catalogNumber,
        fileSize: m.fileSize,
        manifest: m,
      });
    }
  }

  return list;
}

export function findSelectedStagingEntry(
  entries: readonly UnifiedStagingEntry[],
  selectedKey: string | null,
): UnifiedStagingEntry | null {
  if (!selectedKey) return null;
  const exact = entries.find((e) => e.key === selectedKey);
  if (exact) return exact;
  if (selectedKey.startsWith('f:')) {
    const targetTemp = selectedKey.slice(2);
    const byTemp = entries.find((e) => e.tempPath === targetTemp);
    if (byTemp) return byTemp;
    const baseName = targetTemp.split(/[\\/]/).pop() ?? '';
    if (baseName) {
      return entries.find((e) => e.filename === baseName) ?? null;
    }
  }
  return null;
}

export function buildServerDraftFields(
  selected: UnifiedStagingEntry | null,
  performerPreview: ManifestPerformerPreview | null,
  selectedManifestId: number | null,
): DraftFields {
  const manifestTags = selected?.manifest?.tags ?? [];
  const orderedTags = resolveDraftTagPills(
    manifestTags.map((tag) => tag.name),
    {
      manifestTags,
      performerPreview,
      selectedManifestId,
    },
  ).map((entry) => entry.tagName);
  return {
    title: selected?.manifest?.title ?? '',
    mediaDate: selected?.manifest?.mediaDate ?? '',
    tagsText: orderedTags.join(', '),
  };
}

export function computeTargetRelativePathPreview(
  selected: UnifiedStagingEntry,
  targetSubdir: string,
  autoDateSubdir: boolean,
  draftMediaDate: string,
  now: Date = new Date(),
): string {
  if (
    selected.manifest &&
    (selected.manifest.state === 'moving' ||
      selected.manifest.state === 'failed' ||
      selected.manifest.state === 'indexed')
  ) {
    return selected.targetRelativePath;
  }
  const cleanSubdir = targetSubdir.trim();
  if (!autoDateSubdir) {
    const joined = joinRelativePath(cleanSubdir, selected.filename);
    return joined.ok ? joined.path : selected.targetRelativePath;
  }
  const parsed = parseIsoYearMonth(draftMediaDate);
  const yyyyMm = parsed
    ? `${parsed.year}/${parsed.month}`
    : `${String(now.getFullYear()).padStart(4, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}`;
  const joined = joinRelativePath(cleanSubdir, yyyyMm, selected.filename);
  return joined.ok ? joined.path : selected.targetRelativePath;
}

export interface IngestionPollGateInput {
  readonly active: boolean;
  readonly pageVisible: boolean;
  readonly hasRunningHostTask: boolean;
  readonly hasLocalExecution: boolean;
  readonly busyOp: string | null;
}

export function shouldPollIngestionServer(state: IngestionPollGateInput): boolean {
  if (!state.active || !state.pageVisible) return false;
  return state.hasRunningHostTask || state.hasLocalExecution || state.busyOp === 'fetch';
}

export function buildPerformerPreviewKey(
  manifest: IngestionManifest | null,
  aliases: readonly PerformerAliasRecord[],
  pendingQueue: readonly PerformerReviewItem[],
): string | null {
  if (!manifest) return null;
  return JSON.stringify({
    m: [
      manifest.id,
      manifest.state,
      manifest.reviewDecision,
      manifest.updatedAt,
      manifest.actresses,
      manifest.tags.map((t) => [t.name, t.tagId ?? null, t.kind ?? null]),
    ],
    a: aliases.map((a) => [
      a.id,
      a.rawAlias,
      a.normalizedName,
      a.tagId,
      a.tagName,
      a.tagKind,
      a.targetArchived,
      a.needsRemediation,
      a.policy,
      a.isAmbiguous,
      a.note,
    ]),
    q: pendingQueue
      .filter((q) => q.manifestId === manifest.id)
      .map((q) => [
        q.id,
        q.manifestId,
        q.rawName,
        q.normalizedName,
        q.reason,
        q.status,
        q.resolutionMode,
        q.resolvedTagId,
        q.candidateTags.map((c) => [c.id, c.name, c.kind]),
      ]),
  });
}
