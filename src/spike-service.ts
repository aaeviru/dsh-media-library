import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyMediaBackfill, buildBackfillDraftFromMetadata,
  createBackfillMetadataProvider, prepareBackfillLookup,
} from './backfill/index.ts';
import {
  buildMetadataTagRules,
  isTagBlacklisted,
  normalizeTagRuleKey,
  parseTagListConfig,
  type MetadataTagRules,
} from './domain/metadata-tag-rules.ts';
import { parsePositiveMediaId } from './domain/normalize.ts';
import { resolveStructuredWriterKind } from './ingestion/providers/shared.ts';
import {
  commitIngestionManifest, defaultIngestionFileOps, ensureManifestForStagingFile,
  fetchMetadataForManifest, listIngestionManifests, listIngestionTasks,
  reconcileIngestionManifests, reviewIngestionManifest, scanStagingDirectory,
  softDeleteStagingFile, type IngestionFileOps,
} from './ingestion/index.ts';
import {
  LEGACY_BLACKLIST_META_KEY,
  addAlias, addTagBlacklistEntries, addTagParent, applyBulkTagKindBackfill, archiveAndBlacklistTag,
  archiveTag, clearTagBlacklist, createTag, listTagBlacklist, listTopTagGroups,
  mergeTags, moveIndexedMediaFile, previewBulkTagKindBackfill, previewMerge, removeAlias,
  removeTagBlacklistEntry, removeTagParent, renameTag, reorderTopTagGroups, restoreTag,
  setMediaTags, setTagTopGroup, softDeleteIndexedMediaFile, syncLegacyConfigBlacklist,
  updateTagKind,
} from './mutations/index.ts';
import { normalizeLabel } from './mutations/transaction.ts';
import {
  deletePerformerAlias, evaluateManifestPerformers, listPerformerAliases,
  listPerformerReviewQueue, previewTagNames, promotePerformerTagToManual,
  resolvePerformerReview, upsertPerformerAlias,
} from './performers/index.ts';
import {
  DatabaseLifecycle, probeNodeSqliteBuiltIn, resolveLocalDataDir, resolveRuntimePaths,
} from './runtime/database-lifecycle.ts';
import { ExecutionLocks } from './runtime/execution-locks.ts';
import {
  DEFAULT_M1_ROOT_ID, DEFAULT_M1_TEST_ITEMS, MediaPathsConfig,
  type EffectiveRootsSnapshot, type MediaPathsConfigOptions, type SpikeOverrideFileSchema,
} from './runtime/media-paths-config.ts';
import {
  NativeMediaActions, classifyFsError, defaultNativeOpener, defaultUncFileProbe,
  type FileProbeFn, type FileProbeResult, type NativeOpener,
} from './runtime/native-media-actions.ts';
import {
  getMediaDetailInDatabase, listTagsInDatabase, searchMediaInDatabase,
} from './search/search-repository.ts';
import type * as T from './types.ts';

export {
  DEFAULT_M1_ROOT_ID, DEFAULT_M1_TEST_ITEMS, classifyFsError, defaultNativeOpener,
  defaultUncFileProbe, probeNodeSqliteBuiltIn, resolveLocalDataDir,
  type EffectiveRootsSnapshot, type FileProbeFn, type FileProbeResult,
  type NativeOpener, type SpikeOverrideFileSchema,
};

export interface SpikeServiceOptions extends Omit<MediaPathsConfigOptions, 'spikeOverridePath'> {
  readonly baseDir?: string | undefined;
  readonly dataDirName?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly supportedMaxVersion?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly ingestionFileOps?: IngestionFileOps | undefined;
  readonly opener?: NativeOpener | undefined;
  readonly fileProbe?: FileProbeFn | undefined;
}

type CodeWriteError = { readonly ok: false; readonly code: 'READ_ONLY_DEGRADED' | 'IN_PROGRESS'; readonly message: string };
type FileOpError = CodeWriteError | { readonly ok: false; readonly code: 'PATH_TRAVERSAL_REJECTED'; readonly message: string };

const hasRawPathField = (input: unknown, fields: readonly ('uncPath' | 'tempPath')[]): boolean =>
  Boolean(input && typeof input === 'object' && fields.some((f) => (input as Record<string, unknown>)[f] !== undefined));

const fetchIngestionError = (reason: string): T.FetchedMetadataCandidate => ({
  ok: false, provider: null, category: 'client_error', reason, sourceUrl: '',
  title: null, writer: null, actresses: [], mediaDate: null, candidateTags: [], manifest: null,
});

const fetchBackfillError = (
  code: NonNullable<T.FetchBackfillMetadataResult['code']>,
  reason: string,
): T.FetchBackfillMetadataResult => ({
  ok: false, code, category: 'client_error', reason, provider: null, sourceUrl: '',
  resolvedCode: null, media: null, remote: null, suggested: null,
  candidateTagPreviews: [], performers: { autoMatched: [], pending: [] },
});

const reconcileFailure = (
  errors: readonly string[],
  manifests: readonly T.IngestionManifest[],
  activeTask?: T.IngestionTask,
): T.ReconcileIngestionResult => ({
  ok: false, reconciledCount: 0, copiedNotDeletedFixed: 0, movedNotIndexedFixed: 0,
  indexedButMissingMarked: 0, errors, manifests, ...(activeTask ? { activeTask } : {}),
});

export class MediaLibrarySpikeService {
  readonly lifecycle: DatabaseLifecycle;
  readonly config: MediaPathsConfig;
  readonly locks: ExecutionLocks;
  readonly nativeActions: NativeMediaActions;

  private readonly ingestionFileOps: IngestionFileOps;
  private readonly now: () => Date;
  private readonly lastBackfillFetchByMediaId = new Map<
    string,
    {
      readonly revision: number;
      readonly actresses: readonly string[];
      readonly writerTagKinds: Readonly<Record<string, 'seller' | 'studio'>>;
    }
  >();

  constructor(options: SpikeServiceOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.ingestionFileOps = options.ingestionFileOps ?? defaultIngestionFileOps;
    const paths = resolveRuntimePaths(options);
    this.config = new MediaPathsConfig({ ...options, spikeOverridePath: paths.spikeOverridePath });
    this.locks = new ExecutionLocks({ localDatabasePath: paths.localDatabasePath, now: this.now });
    this.lifecycle = new DatabaseLifecycle({
      baseDir: options.baseDir, dataDirName: options.dataDirName, dbPath: options.dbPath,
      supportedMaxVersion: options.supportedMaxVersion, now: this.now,
      backupSettings: this.config, getLiveTaskIds: () => this.locks.getLiveTaskIds(),
    });
    this.nativeActions = new NativeMediaActions({
      config: this.config, lifecycle: this.lifecycle, opener: options.opener, fileProbe: options.fileProbe,
    });
  }

  // --- Lifecycle, Config, Overview, Backup & Native Actions ---
  initialize(): Promise<void> { return this.lifecycle.initialize(); }
  getEffectiveRootsAndItems(): EffectiveRootsSnapshot { return this.config.getEffectiveRootsAndItems(); }
  getSpikeStatus(): T.SpikeStatus { return this.config.getSpikeStatus(this.lifecycle, probeNodeSqliteBuiltIn()); }
  getOpsStatus(): Promise<T.OpsStatus> { return this.lifecycle.getOpsStatus(); }
  createBackup(input?: T.CreateBackupInput): Promise<T.CreateBackupResult> { return this.lifecycle.createBackup(input); }
  exportMappingReport(input: T.ExportMappingReportInput): Promise<T.ExportMappingReportResult> { return this.lifecycle.exportMappingReport(input); }
  openMedia(mediaId: string): Promise<T.MediaActionResult> { return this.nativeActions.openMedia(mediaId); }
  revealMedia(mediaId: string): Promise<T.MediaActionResult> { return this.nativeActions.revealMedia(mediaId); }
  probeMedia(mediaId: string): Promise<T.MediaActionResult> { return this.nativeActions.probeMedia(mediaId); }
  openStagingFile(input: T.OpenStagingFileInput): Promise<T.MediaActionResult> { return this.nativeActions.openStagingFile(input); }

  getLibraryOverview(): Promise<T.LibraryOverview> {
    const snap = this.config.getEffectiveRootsAndItems();
    return this.lifecycle.getLibraryOverview(snap.activeUncRoot, snap.defaultTagStudioSourcePath);
  }
  importTagStudioCopy(input?: T.ImportTagStudioInput): Promise<T.ImportTagStudioResult> {
    const snap = this.config.getEffectiveRootsAndItems();
    return this.lifecycle.importTagStudioCopy(input, snap.activeUncRoot, snap.defaultTagStudioSourcePath);
  }

  // --- Search & Tag Mutations ---
  listTags(input?: T.ListTagsInput): Promise<T.ListTagsResult> { return this.lifecycle.withReadDb((db) => listTagsInDatabase(db, input)); }
  getMedia(input: T.GetMediaInput): Promise<T.MediaDetailItem | null> { return this.lifecycle.withReadDb((db) => getMediaDetailInDatabase(db, input.mediaId)); }
  previewMerge(input: T.PreviewMergeInput): Promise<T.MergePreviewResult> { return this.lifecycle.withReadDb((db) => previewMerge(db, input)); }
  createTag(input: T.CreateTagInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => createTag(db, input)); }
  renameTag(input: T.RenameTagInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => renameTag(db, input)); }
  addAlias(input: T.AliasInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => addAlias(db, input)); }
  removeAlias(input: T.AliasInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => removeAlias(db, input)); }
  addTagParent(input: T.TagParentInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => addTagParent(db, input)); }
  removeTagParent(input: T.TagParentInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => removeTagParent(db, input)); }
  updateTagKind(input: T.UpdateTagKindInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => updateTagKind(db, input)); }
  listTopTagGroups(): Promise<T.TopTagGroup[]> { return this.lifecycle.withReadDb((db) => listTopTagGroups(db)); }
  setTagTopGroup(input: T.SetTagTopGroupInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => setTagTopGroup(db, input)); }
  reorderTopTagGroups(input: T.ReorderTopTagGroupsInput): Promise<T.ReorderTopTagGroupsResult> { return this.lifecycle.withWriteDb((db) => reorderTopTagGroups(db, input)); }
  previewBulkTagKindBackfill(input: T.PreviewBulkTagKindBackfillInput): Promise<T.BulkTagKindBackfillPreviewResult> {
    return this.lifecycle.withReadDb((db) => previewBulkTagKindBackfill(db, input));
  }
  applyBulkTagKindBackfill(input: T.ApplyBulkTagKindBackfillInput): Promise<T.ApplyBulkTagKindBackfillResult> {
    return this.lifecycle.withWriteDb((db) => applyBulkTagKindBackfill(db, input, { now: this.now }));
  }
  setMediaTags(input: T.SetMediaTagsInput): Promise<T.SetMediaTagsResult> { return this.lifecycle.withWriteDb((db) => setMediaTags(db, input)); }
  archiveTag(input: T.TagRevisionInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => archiveTag(db, input)); }
  restoreTag(input: T.TagRevisionInput): Promise<T.TagMutationResult> { return this.lifecycle.withWriteDb((db) => restoreTag(db, input)); }

  async searchMedia(input?: T.SearchMediaInput): Promise<T.SearchMediaResult> {
    const start = performance.now();
    const result = await this.lifecycle.withReadDb((db) => searchMediaInDatabase(db, input));
    return { ...result, elapsedMs: Number((performance.now() - start).toFixed(2)) };
  }

  mergeTags(input: T.MergeTagsInput): Promise<T.MergeTagsResult> {
    return this.lifecycle.withWriteDb((db) => {
      const active = this.locks.findTagMergeFreezeTask(db, input);
      return active
        ? { ok: false, code: 'IN_PROGRESS' as const, message: `Task #${active.id} freezes references to these tags until it finishes.`, failures: [] }
        : mergeTags(db, input);
    });
  }

  // --- Shared Guarded Write Helpers ---
  private async runStagingGuardedWrite<TResult extends { readonly ok: boolean }>(
    fn: (db: DatabaseSync) => TResult | Promise<TResult>,
    options?: { readonly trackStagingOp?: boolean },
  ): Promise<TResult | CodeWriteError> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) return { ok: false, code: 'READ_ONLY_DEGRADED', message: this.lifecycle.degradedReason() };
    const deleteBusy = this.locks.getStagingDeleteBusyMessage();
    if (deleteBusy) return { ok: false, code: 'IN_PROGRESS', message: deleteBusy };
    const exec = () => this.lifecycle.withReadDb(fn);
    const res = options?.trackStagingOp ? await this.locks.trackStagingOp(exec) : await exec();
    if (res.ok) await this.lifecycle.maybeTriggerDailyAutoBackup();
    return res;
  }

  private runPerformerWrite<TResult extends { readonly ok: boolean }>(
    findFreeze: ((db: DatabaseSync) => T.IngestionTask | null) | null,
    fn: (db: DatabaseSync) => TResult,
  ): Promise<TResult | CodeWriteError> {
    return this.runStagingGuardedWrite((db) => {
      const active = findFreeze?.(db) ?? null;
      return active
        ? ({ ok: false, code: 'IN_PROGRESS', message: `Task #${active.id} freezes this performer input.` } as const)
        : fn(db);
    });
  }

  private async runFileLockedWrite<TResult extends { readonly ok: boolean }>(
    input: unknown,
    rawPathFields: readonly ('uncPath' | 'tempPath')[],
    rawPathError: string,
    targetKey: string,
    lockMessage: string,
    fn: (db: DatabaseSync) => Promise<TResult>,
    precheck?: () => TResult | null,
  ): Promise<TResult | FileOpError> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) return { ok: false, code: 'READ_ONLY_DEGRADED', message: this.lifecycle.degradedReason() };
    if (hasRawPathField(input, rawPathFields)) return { ok: false, code: 'PATH_TRAVERSAL_REJECTED', message: rawPathError };
    const precheckError = precheck?.();
    if (precheckError) return precheckError;
    const res = await this.locks.acquireFileLock<TResult | { readonly ok: false; readonly code: 'IN_PROGRESS'; readonly message: string }>(
      targetKey, lockMessage,
      (busyMessage) => ({ ok: false, code: 'IN_PROGRESS', message: busyMessage }),
      () => this.lifecycle.withReadDb(fn),
    );
    if (res.ok) await this.lifecycle.maybeTriggerDailyAutoBackup();
    return res;
  }

  // --- Recoverable Media Ingestion & Staging ---
  listIngestionManifests(): Promise<T.IngestionManifest[]> { return this.lifecycle.withReadDb((db) => listIngestionManifests(db)); }
  listIngestionTasks(): Promise<T.IngestionTask[]> { return this.lifecycle.withReadDb((db) => listIngestionTasks(db, 20, this.now)); }

  private async resolveManifestId(
    db: DatabaseSync,
    input: { readonly manifestId?: number | undefined; readonly relativePath?: string | undefined },
  ): Promise<number | undefined> {
    if (input.manifestId) return input.manifestId;
    if (hasRawPathField(input, ['tempPath'])) {
      throw new Error('PATH_TRAVERSAL_REJECTED: Client must submit manifestId or staging relativePath, not raw tempPath.');
    }
    if (!input.relativePath) return undefined;
    const { stagingDir, roots } = this.config.requireStagingResolution();
    const created = await ensureManifestForStagingFile(db, {
      relativePath: input.relativePath, stagingDir,
      targetRootId: DEFAULT_M1_ROOT_ID, targetSubdir: this.config.getRawIngestionTargetSubdir(),
      autoDateSubdir: this.config.getAutoDateSubdir(), roots, fileOps: this.ingestionFileOps, now: this.now,
    });
    return created.id;
  }

  async scanStagingFiles(): Promise<T.ScanStagingResult> {
    await this.lifecycle.initialize();
    const staging = this.config.resolveStagingDir();
    const targetSubdir = this.config.getIngestionTargetSubdir();
    const autoDateSubdir = this.config.getAutoDateSubdir();
    const failScan = async (error: string): Promise<T.ScanStagingResult> => ({
      ok: false, stagingDir: staging.displayStagingDir, targetRootId: DEFAULT_M1_ROOT_ID,
      targetSubdir, autoDateSubdir, elapsedMs: 0, files: [], manifests: await this.listIngestionManifests(), error,
    });
    if (staging.isPlaceholderUnc) return failScan('Please configure your real NAS uncRoot or stagingDir before scanning temp.');
    return this.lifecycle.withGuardedWrite(
      { onDegraded: (reason) => failScan(`READ_ONLY_DEGRADED: ${reason}`) },
      (db) => scanStagingDirectory(db, {
        stagingDir: staging.displayStagingDir, targetRootId: DEFAULT_M1_ROOT_ID, targetSubdir,
        autoDateSubdir, roots: staging.roots, timeoutMs: this.config.getProbeTimeoutMs(),
        fileOps: this.ingestionFileOps, now: this.now,
      }),
    );
  }

  async fetchIngestionMetadata(input: T.FetchIngestionMetadataInput): Promise<T.FetchedMetadataCandidate> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) return fetchIngestionError(`READ_ONLY_DEGRADED: ${this.lifecycle.degradedReason()}`);
    const deleteBusy = this.locks.getStagingDeleteBusyMessage();
    if (deleteBusy) return fetchIngestionError(`IN_PROGRESS: ${deleteBusy}`);
    const outcome = await this.locks.trackStagingOp(() =>
      this.lifecycle.withReadDb(async (db) => {
        const fetcher = this.config.createMetadataFetcher();
        const manifestId = await this.resolveManifestId(db, input);
        if (!manifestId) return { completed: false, result: fetchIngestionError('Either manifestId or relativePath is required.') };
        return this.locks.runFetchTask(db, {
          targetKey: `manifest:${manifestId}`, message: `Fetching metadata for manifest #${manifestId}...`,
          onBusy: (e) => fetchIngestionError(`IN_PROGRESS: ${e.message || 'Task already running for this item.'}`),
          formatFinish: (res) => ({
            status: res.ok ? 'succeeded' : 'failed',
            message: res.ok ? `Fetched from ${res.provider}: ${res.title ?? ''}` : `[${res.category}] ${res.reason}`,
          }),
        }, () => fetchMetadataForManifest(db, manifestId, fetcher, this.now, this.resolveEffectiveMetadataTagRules(db, false)));
      }),
    );
    if (outcome.completed) await this.lifecycle.maybeTriggerDailyAutoBackup();
    return outcome.result;
  }

  reviewIngestion(input: T.ReviewIngestionInput): Promise<T.ReviewIngestionResult> {
    return this.runStagingGuardedWrite(async (db) => {
      const manifestId = await this.resolveManifestId(db, input);
      if (!manifestId) return { ok: false as const, code: 'INVALID_INPUT' as const, message: 'Either manifestId or relativePath is required.' };
      const active = this.locks.findManifestFreezeTask(db, manifestId);
      if (active) return { ok: false as const, code: 'IN_PROGRESS' as const, message: `Task #${active.id} freezes this Manifest until it finishes.` };
      return reviewIngestionManifest(db, { ...input, manifestId }, this.now, {
        targetSubdir: this.config.getRawIngestionTargetSubdir(),
        autoDateSubdir: this.config.getAutoDateSubdir(),
        roots: this.config.getEffectiveRootsAndItems().roots,
      });
    }, { trackStagingOp: true });
  }

  commitIngestion(input: T.CommitIngestionInput): Promise<T.CommitIngestionResult> {
    return this.runStagingGuardedWrite((db) =>
      this.locks.runFileIngestionTask<T.CommitIngestionResult>(db, {
        targetKey: `manifest:${input.manifestId}`, op: 'commit',
        message: `Moving & indexing manifest #${input.manifestId}...`,
        onBusy: (e) => ({ ok: false, code: 'IN_PROGRESS', activeTask: e, message: `Task #${e.id}: ${e.message}` || 'Move & index already in progress for this item.' }),
        formatFinish: (r) => ({ status: r.ok ? 'succeeded' : 'failed', message: r.message + (r.warning ? ` (${r.warning})` : '') }),
      }, (onPhase) => {
        const { stagingDir, roots } = this.config.requireStagingResolution();
        return commitIngestionManifest(db, {
          manifestId: input.manifestId, allowCrossDeviceCopy: this.config.getAllowCrossDeviceCopy(),
          stagingDir, targetSubdir: this.config.getRawIngestionTargetSubdir(),
          autoDateSubdir: this.config.getAutoDateSubdir(), onPhase, roots, fileOps: this.ingestionFileOps, now: this.now,
        });
      }),
    );
  }

  reconcileIngestion(): Promise<T.ReconcileIngestionResult> {
    return this.lifecycle.withGuardedWrite<T.ReconcileIngestionResult>(
      {
        onDegraded: async (reason) => reconcileFailure([`READ_ONLY_DEGRADED: ${reason}`], await this.listIngestionManifests()),
        shouldBackup: (res) => res.reconciledCount > 0,
      },
      (db) => this.locks.runFileIngestionTask<T.ReconcileIngestionResult>(db, {
        targetKey: 'reconcile:all', op: 'reconcile', message: 'Reconciling interrupted ingestion manifests...',
        onBusy: (e) => reconcileFailure([`Task #${e.id}: ${e.message}` || 'Reconcile already in progress.'], listIngestionManifests(db), e),
        formatFinish: (r) => ({ status: r.ok ? 'succeeded' : 'failed', message: r.ok ? `Reconciled ${r.reconciledCount} manifest(s).` : r.errors.join('; ') }),
      }, (onPhase) => {
        const { stagingDir, roots } = this.config.requireStagingResolution();
        return reconcileIngestionManifests(db, {
          roots, stagingDir, onPhase, fileOps: this.ingestionFileOps, now: this.now,
        });
      }),
    );
  }

  deleteStagingFile(input: T.DeleteStagingFileInput): Promise<T.DeleteStagingFileResult> {
    let stagingDir = '';
    const targetKey = input.manifestId !== undefined ? `manifest:${input.manifestId}` : `staging:${input.relativePath ?? ''}`;
    return this.runFileLockedWrite<T.DeleteStagingFileResult>(
      input, ['tempPath'], 'Client must submit manifestId or staging relativePath, not raw tempPath.',
      targetKey, 'Moving staged file to .trash...',
      (db) => softDeleteStagingFile(db, {
        manifestId: input.manifestId, relativePath: input.relativePath, expectedFileSize: input.expectedFileSize,
        stagingDir, fileOps: this.ingestionFileOps, now: this.now,
      }),
      () => {
        const staging = this.config.resolveStagingDir();
        if (!staging.ok) return { ok: false, code: 'INVALID_INPUT', message: 'Staging temp directory is not configured.' };
        stagingDir = staging.stagingDir;
        return null;
      },
    );
  }

  private hasBlacklistTables(db: DatabaseSync): boolean {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('metadata_tag_blacklist', 'app_meta')")
      .all() as Array<{ name: string }>;
    return rows.length === 2;
  }

  private readUnsyncedLegacyBlacklistEntries(db: DatabaseSync, legacyRaw: string | undefined): string[] {
    const parsed = parseTagListConfig(legacyRaw);
    if (parsed.length === 0) return [];
    const canonicalKeys = [...new Set(parsed.map((name) => normalizeTagRuleKey(name)).filter(Boolean))].sort();
    if (canonicalKeys.length === 0) return [];
    const fingerprint = canonicalKeys.join('\n');
    try {
      const existing = db
        .prepare('SELECT value FROM app_meta WHERE key = ?')
        .get(LEGACY_BLACKLIST_META_KEY) as { value: string } | undefined;
      if (existing && existing.value === fingerprint) {
        return [];
      }
    } catch {
      return parsed;
    }
    return parsed;
  }

  private resolveEffectiveMetadataTagRules(db: DatabaseSync, readOnly = false): MetadataTagRules {
    const rawConfig = this.config.getRawMetadataTagRulesConfig();
    if (!this.hasBlacklistTables(db)) {
      return buildMetadataTagRules(rawConfig);
    }
    if (!readOnly) {
      syncLegacyConfigBlacklist(db, rawConfig.metadataTagBlacklist, { now: this.now });
    }
    const dbNames = listTagBlacklist(db).map((entry) => entry.rawName);
    const unsyncedLegacy = readOnly
      ? this.readUnsyncedLegacyBlacklistEntries(db, rawConfig.metadataTagBlacklist)
      : [];
    const combinedBlacklist = [...dbNames, ...unsyncedLegacy].join('\n');
    return buildMetadataTagRules({
      fc2DefaultTags: rawConfig.fc2DefaultTags,
      avWikiDefaultTags: rawConfig.avWikiDefaultTags,
      metadataTagBlacklist: combinedBlacklist,
    });
  }

  // --- Scraped-Tag Blacklist (SQLite single source of truth) ---
  async listTagBlacklist(): Promise<T.TagBlacklistEntry[]> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) {
      return this.lifecycle.withDegradedReadOnlyDb((db) => {
        const rawConfig = this.config.getRawMetadataTagRulesConfig();
        if (!this.hasBlacklistTables(db)) {
          const legacy = parseTagListConfig(rawConfig.metadataTagBlacklist);
          return legacy.map((rawName, idx) => ({
            id: -(idx + 1),
            rawName,
            normalizedName: normalizeTagRuleKey(rawName),
            createdAt: '',
          }));
        }
        const entries = listTagBlacklist(db);
        const existingKeys = new Set(entries.map((entry) => entry.normalizedName));
        const unsynced = this.readUnsyncedLegacyBlacklistEntries(db, rawConfig.metadataTagBlacklist);
        const extras: T.TagBlacklistEntry[] = [];
        for (const rawName of unsynced) {
          const norm = normalizeTagRuleKey(rawName);
          if (!norm || existingKeys.has(norm)) continue;
          existingKeys.add(norm);
          extras.push({ id: -(extras.length + 1), rawName, normalizedName: norm, createdAt: '' });
        }
        return [...entries, ...extras];
      });
    }
    const rawConfig = this.config.getRawMetadataTagRulesConfig();
    return this.lifecycle.withReadDb((db) => {
      syncLegacyConfigBlacklist(db, rawConfig.metadataTagBlacklist, { now: this.now });
      return listTagBlacklist(db);
    });
  }

  async addTagBlacklistEntries(input: T.AddTagBlacklistInput): Promise<T.AddTagBlacklistResult> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) {
      return { ok: false, code: 'READ_ONLY_DEGRADED', message: this.lifecycle.degradedReason() || 'Database is read-only.' };
    }
    const rawConfig = this.config.getRawMetadataTagRulesConfig();
    const res = await this.lifecycle.withReadDb((db) => {
      syncLegacyConfigBlacklist(db, rawConfig.metadataTagBlacklist, { now: this.now });
      return addTagBlacklistEntries(db, input?.names ?? [], { now: this.now });
    });
    if (res.ok && res.addedCount > 0) await this.lifecycle.maybeTriggerDailyAutoBackup();
    return res;
  }

  async removeTagBlacklistEntry(input: T.RemoveTagBlacklistInput): Promise<T.RemoveTagBlacklistResult> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) {
      return { ok: false, code: 'READ_ONLY_DEGRADED', message: this.lifecycle.degradedReason() || 'Database is read-only.' };
    }
    const rawConfig = this.config.getRawMetadataTagRulesConfig();
    const res = await this.lifecycle.withReadDb((db) => {
      syncLegacyConfigBlacklist(db, rawConfig.metadataTagBlacklist, { now: this.now });
      return removeTagBlacklistEntry(db, input ?? {}, { now: this.now });
    });
    if (res.ok && res.removedCount > 0) await this.lifecycle.maybeTriggerDailyAutoBackup();
    return res;
  }

  async clearTagBlacklist(): Promise<T.ClearTagBlacklistResult> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) {
      return { ok: false, code: 'READ_ONLY_DEGRADED', message: this.lifecycle.degradedReason() || 'Database is read-only.' };
    }
    const rawConfig = this.config.getRawMetadataTagRulesConfig();
    const res = await this.lifecycle.withReadDb((db) => {
      syncLegacyConfigBlacklist(db, rawConfig.metadataTagBlacklist, { now: this.now });
      return clearTagBlacklist(db, { now: this.now });
    });
    if (res.ok && res.removedCount > 0) await this.lifecycle.maybeTriggerDailyAutoBackup();
    return res;
  }

  async archiveAndBlacklistTag(input: T.ArchiveAndBlacklistTagInput): Promise<T.ArchiveAndBlacklistTagResult> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) {
      return this.lifecycle.makeDegradedMutationError();
    }
    const rawConfig = this.config.getRawMetadataTagRulesConfig();
    const res = await this.lifecycle.withReadDb((db) => {
      syncLegacyConfigBlacklist(db, rawConfig.metadataTagBlacklist, { now: this.now });
      return archiveAndBlacklistTag(db, input, { now: this.now });
    });
    if (res.ok) await this.lifecycle.maybeTriggerDailyAutoBackup();
    return res;
  }

  // --- Performers & Tag Preview ---
  listPerformerAliases(): Promise<T.PerformerAliasRecord[]> { return this.lifecycle.withReadDb((db) => listPerformerAliases(db)); }
  listPerformerReviewQueue(input?: T.ListPerformerReviewInput): Promise<T.PerformerReviewItem[]> { return this.lifecycle.withReadDb((db) => listPerformerReviewQueue(db, input)); }
  upsertPerformerAlias(input: T.UpsertPerformerAliasInput): Promise<T.UpsertPerformerAliasResult> { return this.runPerformerWrite((db) => this.locks.findPerformerRuleFreezeTask(db, input.rawAlias), (db) => upsertPerformerAlias(db, input, { now: this.now })); }
  deletePerformerAlias(input: T.DeletePerformerAliasInput): Promise<T.DeletePerformerAliasResult> { return this.runPerformerWrite((db) => this.locks.findPerformerAliasDeleteFreezeTask(db, input.aliasId), (db) => deletePerformerAlias(db, input, { now: this.now })); }
  resolvePerformerReview(input: T.ResolvePerformerReviewInput): Promise<T.ResolvePerformerReviewResult> { return this.runPerformerWrite((db) => this.locks.findPerformerReviewFreezeTask(db, input), (db) => resolvePerformerReview(db, input, { now: this.now })); }
  promotePerformerTagToManual(input: T.PromotePerformerTagInput): Promise<T.PromotePerformerTagResult> { return this.runPerformerWrite(null, (db) => promotePerformerTagToManual(db, input, { now: this.now })); }

  async previewManifestPerformers(input: T.PreviewManifestPerformersInput): Promise<T.ManifestPerformerPreview> {
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) {
      return this.lifecycle.withDegradedReadOnlyDb((db) => ({
        ...evaluateManifestPerformers(db, input.manifestId, { now: this.now, readOnly: true }), canCommit: false,
      }));
    }
    const res = await this.lifecycle.withReadDb((db) => evaluateManifestPerformers(db, input.manifestId, { now: this.now }));
    await this.lifecycle.maybeTriggerDailyAutoBackup();
    return res;
  }

  async previewTagNames(input: T.PreviewTagNamesInput): Promise<T.NormalTagPreviewEntry[]> {
    const cleaned = (Array.isArray(input?.names) ? input.names : [])
      .filter((n): n is string => typeof n === 'string').map((n) => n.trim())
      .filter((n) => n.length > 0 && normalizeLabel(n).length > 0);
    if (cleaned.length === 0) return [];
    return this.lifecycle.withReadOnlyDb<T.NormalTagPreviewEntry[]>(
      (db) => previewTagNames(db, cleaned),
      () => cleaned.map((rawName) => ({ rawName, matchedTagId: null, matchedTagName: null, matchedVia: 'new' as const })),
    );
  }

  // --- Metadata Backfill ---
  async fetchBackfillMetadata(input: T.FetchBackfillMetadataInput): Promise<T.FetchBackfillMetadataResult> {
    if (hasRawPathField(input, ['uncPath', 'tempPath'])) return fetchBackfillError('PATH_TRAVERSAL_REJECTED', 'Client must submit mediaId and optional catalogCodeOverride, not raw uncPath or tempPath.');
    const trimmedId = typeof input?.mediaId === 'string' ? input.mediaId.trim() : '';
    const numericId = parsePositiveMediaId(input?.mediaId);
    if (numericId === null) return fetchBackfillError('INVALID_INPUT', 'Invalid mediaId: expected a positive numeric media identifier.');
    if (input?.catalogCodeOverride !== undefined && typeof input.catalogCodeOverride !== 'string') return fetchBackfillError('INVALID_INPUT', 'catalogCodeOverride must be a string when provided.');
    const missing = () => fetchBackfillError('MEDIA_NOT_FOUND', `Media #${trimmedId} was not found.`);
    const prep = this.lifecycle.withReadOnlyDb((db) => prepareBackfillLookup(db, trimmedId, input?.catalogCodeOverride), () => ({ ready: false as const, result: missing() }));
    if (!prep.ready) return prep.result;
    const lookup = await createBackfillMetadataProvider(this.config.createMetadataFetcher()).lookup(prep.lookupTarget);
    let tagRules = this.config.getMetadataTagRules();
    const result = this.lifecycle.withReadOnlyDb(
      (db) => {
        tagRules = this.resolveEffectiveMetadataTagRules(db, true);
        return buildBackfillDraftFromMetadata(db, prep.mediaId, lookup, prep.resolvedCode, prep.media.revision, tagRules);
      },
      missing,
    );
    if (result.ok && result.media && result.remote) {
      if (this.lastBackfillFetchByMediaId.size >= 64 && !this.lastBackfillFetchByMediaId.has(result.media.mediaId)) {
        const oldestKey = this.lastBackfillFetchByMediaId.keys().next().value;
        if (oldestKey !== undefined) this.lastBackfillFetchByMediaId.delete(oldestKey);
      }
      const writerKind = resolveStructuredWriterKind(result.provider);
      const writerTagKinds: Record<string, 'seller' | 'studio'> = {};
      if (writerKind && result.remote.writer && !isTagBlacklisted(result.remote.writer, tagRules)) {
        const norm = normalizeLabel(result.remote.writer);
        if (norm) writerTagKinds[norm] = writerKind;
      }
      this.lastBackfillFetchByMediaId.set(result.media.mediaId, {
        revision: result.media.revision,
        actresses: [...result.remote.actresses],
        writerTagKinds,
      });
    }
    return result;
  }

  async applyMediaBackfill(input: T.ApplyMediaBackfillInput): Promise<T.ApplyMediaBackfillResult> {
    if (hasRawPathField(input, ['uncPath', 'tempPath'])) return { ok: false, code: 'INVALID_INPUT', failures: [], message: 'PATH_TRAVERSAL_REJECTED: Client must submit mediaId and backfill fields, not raw uncPath or tempPath.' };
    await this.lifecycle.initialize();
    if (this.lifecycle.isDegraded()) return this.lifecycle.makeDegradedMutationError();
    const deleteBusy = this.locks.getStagingDeleteBusyMessage();
    if (deleteBusy) return { ok: false, code: 'IN_PROGRESS', message: deleteBusy, failures: [] };
    const numericMediaId = parsePositiveMediaId(input?.mediaId);
    const canonicalMediaId = numericMediaId !== null ? String(numericMediaId) : '';
    const recorded = canonicalMediaId ? this.lastBackfillFetchByMediaId.get(canonicalMediaId) : undefined;
    const requiredActresses = recorded && recorded.revision === input?.expectedRevision ? recorded.actresses : undefined;
    const writerTagKinds = recorded && recorded.revision === input?.expectedRevision ? recorded.writerTagKinds : undefined;
    const res = await this.lifecycle.withReadDb((db) => {
      const active = this.locks.findBackfillPerformerFreezeTask(db, input?.performerDecisions);
      return active
        ? { ok: false as const, code: 'IN_PROGRESS' as const, message: `Task #${active.id} freezes this performer input.`, failures: [] }
        : applyMediaBackfill(db, input, { now: this.now, requiredActresses, writerTagKinds });
    });
    if (res.ok) {
      if (canonicalMediaId) this.lastBackfillFetchByMediaId.delete(canonicalMediaId);
      await this.lifecycle.maybeTriggerDailyAutoBackup();
    }
    return res;
  }

  // --- Indexed Media File Operations ---
  moveMedia(input: T.MoveMediaInput): Promise<T.MoveMediaResult> {
    return this.runFileLockedWrite(
      input, ['uncPath', 'tempPath'], 'Client must submit mediaId and targetSubdir, not raw uncPath or tempPath.',
      `media:${input?.mediaId ?? ''}`, `Moving indexed media #${input?.mediaId ?? ''}...`,
      (db) => {
        const roots = this.config.resolveEffectiveRootsForMediaId(db, input.mediaId);
        return moveIndexedMediaFile(db, {
          mediaId: input.mediaId, targetSubdir: input.targetSubdir, expectedRevision: input.expectedRevision,
          roots, stagingDir: this.config.resolveStagingDirForMove(roots), fileOps: this.ingestionFileOps, now: this.now,
        });
      },
    );
  }

  deleteMedia(input: T.DeleteMediaInput): Promise<T.DeleteMediaResult> {
    const label = input?.purgeMissing
      ? `Purging missing media record #${input?.mediaId ?? ''}...`
      : `Moving indexed media #${input?.mediaId ?? ''} to .trash...`;
    return this.runFileLockedWrite(
      input, ['uncPath', 'tempPath'], 'Client must submit mediaId and expectedRevision, not raw uncPath or tempPath.',
      `media:${input?.mediaId ?? ''}`, label,
      (db) => softDeleteIndexedMediaFile(db, {
        mediaId: input.mediaId,
        expectedRevision: input.expectedRevision,
        purgeMissing: input.purgeMissing,
        roots: this.config.resolveEffectiveRootsForMediaId(db, input.mediaId),
        fileOps: this.ingestionFileOps,
        now: this.now,
      }),
    );
  }
}

export { MediaLibrarySpikeService as MediaLibraryService };
