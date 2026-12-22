import type { Context } from '@deepseek-ai/cordis';
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { Config } from './config.ts';
import type { MediaLibraryRemoteServiceShape } from './contracts/remote.ts';
import { MediaLibrarySpikeService } from './spike-service.ts';
import type {
  AddTagBlacklistInput,
  AddTagBlacklistResult,
  AliasInput,
  ApplyBulkTagKindBackfillInput,
  ApplyBulkTagKindBackfillResult,
  ApplyMediaBackfillInput,
  ApplyMediaBackfillResult,
  ArchiveAndBlacklistTagInput,
  ArchiveAndBlacklistTagResult,
  BulkTagKindBackfillPreviewResult,
  ClearTagBlacklistResult,
  CommitIngestionInput,
  CommitIngestionResult,
  CreateBackupInput,
  CreateBackupResult,
  CreateTagInput,
  DeleteMediaInput,
  DeleteMediaResult,
  DeletePerformerAliasInput,
  DeletePerformerAliasResult,
  DeleteStagingFileInput,
  DeleteStagingFileResult,
  ExportMappingReportInput,
  ExportMappingReportResult,
  FetchBackfillMetadataInput,
  FetchBackfillMetadataResult,
  FetchedMetadataCandidate,
  FetchIngestionMetadataInput,
  GetMediaInput,
  ImportTagStudioInput,
  ImportTagStudioResult,
  IngestionManifest,
  IngestionTask,
  LibraryOverview,
  ListPerformerReviewInput,
  ListTagsInput,
  ListTagsResult,
  ManifestPerformerPreview,
  MediaActionResult,
  MediaDetailItem,
  MergePreviewResult,
  MergeTagsInput,
  MergeTagsResult,
  MoveMediaInput,
  MoveMediaResult,
  NormalTagPreviewEntry,
  OpenStagingFileInput,
  OpsStatus,
  PerformerAliasRecord,
  PerformerReviewItem,
  PreviewBulkTagKindBackfillInput,
  PreviewManifestPerformersInput,
  PreviewMergeInput,
  PreviewTagNamesInput,
  PromotePerformerTagInput,
  PromotePerformerTagResult,
  ReconcileIngestionResult,
  RemoveTagBlacklistInput,
  RemoveTagBlacklistResult,
  RenameTagInput,
  ReorderTopTagGroupsInput,
  ReorderTopTagGroupsResult,
  ResolvePerformerReviewInput,
  ResolvePerformerReviewResult,
  ReviewIngestionInput,
  ReviewIngestionResult,
  ScanStagingResult,
  SearchMediaInput,
  SearchMediaResult,
  SetMediaTagsInput,
  SetMediaTagsResult,
  SetTagTopGroupInput,
  SpikeStatus,
  TagBlacklistEntry,
  TagMutationResult,
  TagParentInput,
  TagRevisionInput,
  TopTagGroup,
  UpdateTagKindInput,
  UpsertPerformerAliasInput,
  UpsertPerformerAliasResult,
} from './types.ts';

export type { Config } from './config.ts';

/**
 * Host Remote service for the Media Library plugin.
 * Exposes a strictly mediaId- and controlled-query-based RPC surface over Typert (`mediaLibrary` namespace).
 */
export class MediaLibraryRemote extends TypertRemoteService {
  static inject = ['typert'];

  static get Config(): typeof Config {
    return Config;
  }

  readonly spikeService: MediaLibrarySpikeService;

  constructor(ctx: Context, config: Config) {
    super(ctx, 'mediaLibrary', { namespace: 'mediaLibrary' });
    this.spikeService = new MediaLibrarySpikeService({
      dataDirName: config.dataDir,
      configuredUncRoot: () => config.uncRoot.get(),
      configuredTagStudioCopyPath: () => config.tagstudioCopyPath.get(),
      configuredNasBackupDir: () => config.nasBackupDir.get(),
      configuredStagingDir: () => config.stagingDir.get(),
      allowCrossDeviceCopy: () => config.allowCrossDeviceCopy.get(),
      configuredTargetSubdir: () => config.ingestionTargetSubdir.get(),
      configuredAutoDateSubdir: () => config.ingestionAutoDateSubdir.get(),
      cmadbBaseUrl: () => config.cmadbBaseUrl.get(),
      ppvdbBaseUrl: () => config.ppvdbBaseUrl.get(),
      configuredAvWikiBaseUrl: () => config.avWikiBaseUrl.get(),
      configuredCmadbCookie: () => config.cmadbCookie.get(),
      configuredPpvdbCookie: () => config.ppvdbCookie.get(),
      configuredFc2DefaultTags: () => config.fc2DefaultTags.get(),
      configuredAvWikiDefaultTags: () => config.avWikiDefaultTags.get(),
      configuredMetadataTagBlacklist: () => config.metadataTagBlacklist.get(),
      backupRetentionCount: () => config.backupRetentionCount.get(),
      preMigrateRetentionCount: () => config.preMigrateRetentionCount.get(),
      autoDailyBackup: () => config.autoDailyBackup.get(),
      probeTimeoutMs: () => config.probeTimeoutMs.get(),
    });
  }

  /**
   * Read Host runtime diagnostics, local non-SMB SQLite paths, and M1 test items.
   */
  @Remote('spikeStatus')
  async spikeStatus(): Promise<SpikeStatus> {
    return this.spikeService.getSpikeStatus();
  }

  /**
   * Read local SQLite database overview, counts, and last import summary.
   */
  @Remote('getLibraryOverview')
  async getLibraryOverview(): Promise<LibraryOverview> {
    return this.spikeService.getLibraryOverview();
  }

  /**
   * List or search tags by name, shorthand, or alias.
   */
  @Remote('listTags')
  async listTags(input?: ListTagsInput): Promise<ListTagsResult> {
    return this.spikeService.listTags(input);
  }

  /**
   * Search imported media by text, catalog number, date range, and multi-tag AND filters with stable keyset pagination.
   */
  @Remote('searchMedia')
  async searchMedia(input?: SearchMediaInput): Promise<SearchMediaResult> {
    return this.spikeService.searchMedia(input);
  }

  /**
   * Get full details for a single media item by its mediaId.
   */
  @Remote('getMedia')
  async getMedia(input: GetMediaInput): Promise<MediaDetailItem | null> {
    return this.spikeService.getMedia(input);
  }

  /**
   * Import a read-only TagStudio ts_library.sqlite copy into the local SQLite database.
   */
  @Remote('importTagStudioCopy')
  async importTagStudioCopy(input?: ImportTagStudioInput): Promise<ImportTagStudioResult> {
    return this.spikeService.importTagStudioCopy(input);
  }

  /**
   * Open a media item by its allowlisted mediaId in the default Windows media player.
   * @param mediaId - Registered media item identifier.
   */
  @Remote('openMedia')
  async openMedia(mediaId: string): Promise<MediaActionResult> {
    return this.spikeService.openMedia(mediaId);
  }

  /**
   * Reveal and highlight a media item by its allowlisted mediaId in Windows Explorer.
   * @param mediaId - Registered media item identifier.
   */
  @Remote('revealMedia')
  async revealMedia(mediaId: string): Promise<MediaActionResult> {
    return this.spikeService.revealMedia(mediaId);
  }

  /**
   * Probe whether an allowlisted media item exists on disk and refresh its indexed/missing status without launching the player.
   * @param mediaId - Registered media item identifier.
   */
  @Remote('probeMedia')
  async probeMedia(mediaId: string): Promise<MediaActionResult> {
    return this.spikeService.probeMedia(mediaId);
  }

  /**
   * Move a single indexed video file to a non-empty subdirectory under its allowlisted media root.
   */
  @Remote('moveMedia')
  async moveMedia(input: MoveMediaInput): Promise<MoveMediaResult> {
    return this.spikeService.moveMedia(input);
  }

  /**
   * Soft-delete a single indexed video file into `<root>/.trash` and remove its catalog record and bound tags.
   */
  @Remote('deleteMedia')
  async deleteMedia(input: DeleteMediaInput): Promise<DeleteMediaResult> {
    return this.spikeService.deleteMedia(input);
  }

  /**
   * Create a custom tag (name is trimmed; normalized-name collisions return TAG_NAME_CONFLICT).
   */
  @Remote('createTag')
  async createTag(input: CreateTagInput): Promise<TagMutationResult> {
    return this.spikeService.createTag(input);
  }

  /**
   * Rename a tag using optimistic revision checking.
   */
  @Remote('renameTag')
  async renameTag(input: RenameTagInput): Promise<TagMutationResult> {
    return this.spikeService.renameTag(input);
  }

  /**
   * Add an alias to a tag; clashes with other tags' names or aliases return ALIAS_CONFLICT.
   */
  @Remote('addAlias')
  async addAlias(input: AliasInput): Promise<TagMutationResult> {
    return this.spikeService.addAlias(input);
  }

  /**
   * Remove an alias from a tag using optimistic revision checking.
   */
  @Remote('removeAlias')
  async removeAlias(input: AliasInput): Promise<TagMutationResult> {
    return this.spikeService.removeAlias(input);
  }

  /**
   * Attach a direct parent tag edge in tag_parents with optimistic revision checking and DAG cycle rejection.
   */
  @Remote('addTagParent')
  async addTagParent(input: TagParentInput): Promise<TagMutationResult> {
    return this.spikeService.addTagParent(input);
  }

  /**
   * Remove a direct parent tag edge from tag_parents with optimistic revision checking.
   */
  @Remote('removeTagParent')
  async removeTagParent(input: TagParentInput): Promise<TagMutationResult> {
    return this.spikeService.removeTagParent(input);
  }

  /**
   * Update a single tag's kind (builtin/custom/performer/seller/studio/series) with optimistic revision checking.
   */
  @Remote('updateTagKind')
  async updateTagKind(input: UpdateTagKindInput): Promise<TagMutationResult> {
    return this.spikeService.updateTagKind(input);
  }

  /**
   * List ordered top-level tag display groups (structural kind groups and user-pinned category parent tags).
   */
  @Remote('listTopTagGroups')
  async listTopTagGroups(): Promise<TopTagGroup[]> {
    return this.spikeService.listTopTagGroups();
  }

  /**
   * Pin or unpin a normal tag as a top-level display category group.
   */
  @Remote('setTagTopGroup')
  async setTagTopGroup(input: SetTagTopGroupInput): Promise<TagMutationResult> {
    return this.spikeService.setTagTopGroup(input);
  }

  /**
   * Atomically persist the display priority order of top-level tag groups.
   */
  @Remote('reorderTopTagGroups')
  async reorderTopTagGroups(input: ReorderTopTagGroupsInput): Promise<ReorderTopTagGroupsResult> {
    return this.spikeService.reorderTopTagGroups(input);
  }

  /**
   * Read-only preview of bulk tags.kind backfill by performer_aliases or active descendants of a legacy parent tag.
   */
  @Remote('previewBulkTagKindBackfill')
  async previewBulkTagKindBackfill(input: PreviewBulkTagKindBackfillInput): Promise<BulkTagKindBackfillPreviewResult> {
    return this.spikeService.previewBulkTagKindBackfill(input);
  }

  /**
   * Atomically apply previewed bulk tags.kind backfill while preserving legacy parent tags and tag_parents edges.
   */
  @Remote('applyBulkTagKindBackfill')
  async applyBulkTagKindBackfill(input: ApplyBulkTagKindBackfillInput): Promise<ApplyBulkTagKindBackfillResult> {
    return this.spikeService.applyBulkTagKindBackfill(input);
  }

  /**
   * Atomically add and/or remove tags on up to 200 media items by mediaId and tagId.
   */
  @Remote('setMediaTags')
  async setMediaTags(input: SetMediaTagsInput): Promise<SetMediaTagsResult> {
    return this.spikeService.setMediaTags(input);
  }

  /**
   * Read-only impact preview of merging tag B (source) into tag A (target).
   */
  @Remote('previewMerge')
  async previewMerge(input: PreviewMergeInput): Promise<MergePreviewResult> {
    return this.spikeService.previewMerge(input);
  }

  /**
   * Merge tag B (source) into tag A (target) atomically; B is archived, never deleted.
   */
  @Remote('mergeTags')
  async mergeTags(input: MergeTagsInput): Promise<MergeTagsResult> {
    return this.spikeService.mergeTags(input);
  }

  /**
   * Archive a tag non-destructively (existing associations and search stay readable).
   */
  @Remote('archiveTag')
  async archiveTag(input: TagRevisionInput): Promise<TagMutationResult> {
    return this.spikeService.archiveTag(input);
  }

  /**
   * Restore an archived tag.
   */
  @Remote('restoreTag')
  async restoreTag(input: TagRevisionInput): Promise<TagMutationResult> {
    return this.spikeService.restoreTag(input);
  }

  /**
   * Read backup retention, degraded-mode status, and managed backup inventory.
   */
  @Remote('getOpsStatus')
  async getOpsStatus(): Promise<OpsStatus> {
    return this.spikeService.getOpsStatus();
  }

  /**
   * Create a verified online SQLite backup and prune excess old plugin backups.
   */
  @Remote('createBackup')
  async createBackup(input?: CreateBackupInput): Promise<CreateBackupResult> {
    return this.spikeService.createBackup(input);
  }

  /**
   * Export a portable JSON or CSV mapping report for recovery and audit.
   */
  @Remote('exportMappingReport')
  async exportMappingReport(input: ExportMappingReportInput): Promise<ExportMappingReportResult> {
    return this.spikeService.exportMappingReport(input);
  }

  /**
   * Scan the configured staging temp directory and plan recoverable manifests.
   */
  @Remote('scanStagingFiles')
  async scanStagingFiles(): Promise<ScanStagingResult> {
    return this.spikeService.scanStagingFiles();
  }

  /**
   * List staged/reviewed/moving/indexed/failed ingestion manifests.
   */
  @Remote('listIngestionManifests')
  async listIngestionManifests(): Promise<IngestionManifest[]> {
    return this.spikeService.listIngestionManifests();
  }

  /**
   * List durable ingestion task progress records (running/succeeded/failed/interrupted).
   */
  @Remote('listIngestionTasks')
  async listIngestionTasks(): Promise<IngestionTask[]> {
    return this.spikeService.listIngestionTasks();
  }

  /**
   * Fetch candidate metadata and tags from FC2CMADB/FC2PPVDB for a staged manifest.
   */
  @Remote('fetchIngestionMetadata')
  async fetchIngestionMetadata(input: FetchIngestionMetadataInput): Promise<FetchedMetadataCandidate> {
    return this.spikeService.fetchIngestionMetadata(input);
  }

  /**
   * Record human review approval/rejection and confirmed tags for a manifest.
   */
  @Remote('reviewIngestion')
  async reviewIngestion(input: ReviewIngestionInput): Promise<ReviewIngestionResult> {
    return this.spikeService.reviewIngestion(input);
  }

  /**
   * Execute a reviewed ingestion manifest (move + verify + index + conservative cleanup).
   */
  @Remote('commitIngestion')
  async commitIngestion(input: CommitIngestionInput): Promise<CommitIngestionResult> {
    return this.spikeService.commitIngestion(input);
  }

  /**
   * Reconcile interrupted manifests (copied-not-deleted, moved-not-indexed, indexed-but-missing).
   */
  @Remote('reconcileIngestion')
  async reconcileIngestion(): Promise<ReconcileIngestionResult> {
    return this.spikeService.reconcileIngestion();
  }

  /**
   * Open a video file currently inside the Host-configured staging temp folder using the native player.
   */
  @Remote('openStagingFile')
  async openStagingFile(input: OpenStagingFileInput): Promise<MediaActionResult> {
    return this.spikeService.openStagingFile(input);
  }

  /**
   * Safely soft-delete an unindexed video file inside the staging temp folder into `<stagingDir>/.trash`.
   */
  @Remote('deleteStagingFile')
  async deleteStagingFile(input: DeleteStagingFileInput): Promise<DeleteStagingFileResult> {
    return this.spikeService.deleteStagingFile(input);
  }

  /**
   * Preview deterministic performer-alias matches, pending review items, and normal tag matches for a manifest.
   */
  @Remote('previewManifestPerformers')
  async previewManifestPerformers(input: PreviewManifestPerformersInput): Promise<ManifestPerformerPreview> {
    return this.spikeService.previewManifestPerformers(input);
  }

  /**
   * Pure read-only preview resolving arbitrary draft tag names against active tags and aliases.
   */
  @Remote('previewTagNames')
  async previewTagNames(input: PreviewTagNamesInput): Promise<NormalTagPreviewEntry[]> {
    return this.spikeService.previewTagNames(input);
  }

  /**
   * List explicit performer-alias mappings with remediation and ambiguity metadata.
   */
  @Remote('listPerformerAliases')
  async listPerformerAliases(): Promise<PerformerAliasRecord[]> {
    return this.spikeService.listPerformerAliases();
  }

  /**
   * Create or update a durable performer-alias mapping (normalized source name -> tagId).
   */
  @Remote('upsertPerformerAlias')
  async upsertPerformerAlias(input: UpsertPerformerAliasInput): Promise<UpsertPerformerAliasResult> {
    return this.spikeService.upsertPerformerAlias(input);
  }

  /**
   * Remove a performer-alias mapping by id.
   */
  @Remote('deletePerformerAlias')
  async deletePerformerAlias(input: DeletePerformerAliasInput): Promise<DeletePerformerAliasResult> {
    return this.spikeService.deletePerformerAlias(input);
  }

  /**
   * List pending or historical performer review queue items.
   */
  @Remote('listPerformerReviewQueue')
  async listPerformerReviewQueue(input?: ListPerformerReviewInput): Promise<PerformerReviewItem[]> {
    return this.spikeService.listPerformerReviewQueue(input);
  }

  /**
   * Resolve a performer review queue item (bind existing tag, create performer tag, or skip).
   */
  @Remote('resolvePerformerReview')
  async resolvePerformerReview(input: ResolvePerformerReviewInput): Promise<ResolvePerformerReviewResult> {
    return this.spikeService.resolvePerformerReview(input);
  }

  /**
   * Promote an auto-applied performer-rule media tag association to manual protection.
   */
  @Remote('promotePerformerTagToManual')
  async promotePerformerTagToManual(input: PromotePerformerTagInput): Promise<PromotePerformerTagResult> {
    return this.spikeService.promotePerformerTagToManual(input);
  }

  /**
   * Pure read-only remote FC2 metadata lookup and preview assembly for an indexed media item.
   */
  @Remote('fetchBackfillMetadata')
  async fetchBackfillMetadata(input: FetchBackfillMetadataInput): Promise<FetchBackfillMetadataResult> {
    return this.spikeService.fetchBackfillMetadata(input);
  }

  /**
   * Atomically apply a human-confirmed Metadata Backfill draft (additive-only tags, performers, and base fields).
   */
  @Remote('applyMediaBackfill')
  async applyMediaBackfill(input: ApplyMediaBackfillInput): Promise<ApplyMediaBackfillResult> {
    return this.spikeService.applyMediaBackfill(input);
  }

  /**
   * List all scraped-tag blacklist entries stored in SQLite (with one-time legacy config import when writable).
   */
  @Remote('listTagBlacklist')
  async listTagBlacklist(): Promise<TagBlacklistEntry[]> {
    return this.spikeService.listTagBlacklist();
  }

  /**
   * Add one or more scraped-tag blacklist entries to SQLite atomically.
   */
  @Remote('addTagBlacklistEntries')
  async addTagBlacklistEntries(input: AddTagBlacklistInput): Promise<AddTagBlacklistResult> {
    return this.spikeService.addTagBlacklistEntries(input);
  }

  /**
   * Remove a scraped-tag blacklist entry by id or raw tag name.
   */
  @Remote('removeTagBlacklistEntry')
  async removeTagBlacklistEntry(input: RemoveTagBlacklistInput): Promise<RemoveTagBlacklistResult> {
    return this.spikeService.removeTagBlacklistEntry(input);
  }

  /**
   * Clear all scraped-tag blacklist entries from SQLite.
   */
  @Remote('clearTagBlacklist')
  async clearTagBlacklist(): Promise<ClearTagBlacklistResult> {
    return this.spikeService.clearTagBlacklist();
  }

  /**
   * Atomically archive a tag, optionally detach it from linked media, and add its name to the scraped-tag blacklist.
   */
  @Remote('archiveAndBlacklistTag')
  async archiveAndBlacklistTag(input: ArchiveAndBlacklistTagInput): Promise<ArchiveAndBlacklistTagResult> {
    return this.spikeService.archiveAndBlacklistTag(input);
  }
}

type AssertImplementsContract<T extends MediaLibraryRemoteServiceShape> = T;
export type MediaLibraryRemoteContractParity = AssertImplementsContract<MediaLibraryRemote>;
