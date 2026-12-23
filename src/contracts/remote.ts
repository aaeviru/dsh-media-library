import { z, type ZodType } from 'zod';
import type {
  TypertRemoteCodecSpec,
  TypertRemoteMethodSpec,
  TypertRemoteParameterSpec,
  TypertRemoteSpec,
} from '@deepseek-ai/dsh-typert-protocol';

export const MEDIA_LIBRARY_PACKAGE = '@deepseek-ai/dsh-experimental-media-library';
export const MEDIA_LIBRARY_SERVICE = 'mediaLibrary';

// ---------------------------------------------------------------------------
// Core diagnostics, roots & native open/reveal actions
// ---------------------------------------------------------------------------

export const mediaIdSchema = z.string();

export const mediaRootConfigSchema = z.object({
  rootId: z.string(),
  label: z.string(),
  canonicalUncRoot: z.string(),
  enabled: z.boolean(),
}).readonly();
export type MediaRootConfig = z.infer<typeof mediaRootConfigSchema>;

export const m1TestMediaItemSchema = z.object({
  mediaId: z.string(),
  rootId: z.string(),
  relativePath: z.string(),
  label: z.string(),
  scenario: z.enum(['basic', 'spaces', 'cjk', 'comma', 'long_path', 'missing_file']),
}).readonly();
export type M1TestMediaItem = z.infer<typeof m1TestMediaItemSchema>;

export const mediaActionErrorCodeSchema = z.enum([
  'UNKNOWN_MEDIA_ID',
  'UNMAPPED_ROOT',
  'DISABLED_ROOT',
  'INVALID_UNC_ROOT',
  'INVALID_RELATIVE_PATH',
  'PATH_TRAVERSAL_REJECTED',
  'FILE_NOT_FOUND',
  'NAS_OFFLINE_OR_TIMEOUT',
  'PERMISSION_DENIED',
  'OPENER_FAILED',
]);
export type MediaActionErrorCode = z.infer<typeof mediaActionErrorCodeSchema>;

export const mediaActionResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    mediaId: z.string(),
    action: z.enum(['open', 'reveal', 'probe']),
    resolvedUncPath: z.string(),
    elapsedMs: z.number(),
  }).readonly(),
  z.object({
    ok: z.literal(false),
    mediaId: z.string(),
    action: z.enum(['open', 'reveal', 'probe']),
    code: mediaActionErrorCodeSchema,
    message: z.string(),
    resolvedUncPath: z.string().optional(),
    elapsedMs: z.number(),
  }).readonly(),
]);
export type MediaActionResult = z.infer<typeof mediaActionResultSchema>;

export const spikeStatusSchema = z.object({
  platform: z.string(),
  nodeVersion: z.string(),
  nodeSqliteAvailable: z.boolean(),
  localDataDir: z.string(),
  localDatabasePath: z.string(),
  spikeOverridePath: z.string(),
  activeUncRoot: z.string(),
  ingestionTargetSubdir: z.string().optional(),
  ingestionAutoDateSubdir: z.boolean().optional(),
  roots: z.array(mediaRootConfigSchema).readonly(),
  items: z.array(m1TestMediaItemSchema).readonly(),
}).readonly();
export type SpikeStatus = z.infer<typeof spikeStatusSchema>;

export const libraryOverviewSchema = z.object({
  databasePath: z.string(),
  databaseExists: z.boolean(),
  schemaVersion: z.number(),
  activeUncRoot: z.string(),
  defaultTagStudioSourcePath: z.string(),
  counts: z.object({
    mediaFiles: z.number(),
    tags: z.number(),
    tagAliases: z.number(),
    mediaTags: z.number(),
    importRuns: z.number(),
  }).readonly(),
  lastImport: z.object({
    finishedAt: z.string(),
    status: z.string(),
    sourceFingerprint: z.string(),
    importedEntries: z.number(),
    skippedSidecarEntries: z.number(),
    importedTags: z.number(),
  }).readonly().nullable(),
}).readonly();
export type LibraryOverview = z.infer<typeof libraryOverviewSchema>;

// ---------------------------------------------------------------------------
// Tags, search, media detail & TagStudio import
// ---------------------------------------------------------------------------

export const catalogMatchModeSchema = z.enum(['exact', 'prefix']);
export type CatalogMatchMode = z.infer<typeof catalogMatchModeSchema>;

export const mediaSortFieldSchema = z.enum(['media_date', 'added_at', 'catalog_number', 'filename']);
export type MediaSortField = z.infer<typeof mediaSortFieldSchema>;

export const mediaSortOrderSchema = z.enum(['desc', 'asc']);
export type MediaSortOrder = z.infer<typeof mediaSortOrderSchema>;

export const mediaFileStatusSchema = z.enum([
  'indexed',
  'missing',
  'offline',
  'unmapped',
  'permission_denied',
]);
export type MediaFileStatus = z.infer<typeof mediaFileStatusSchema>;

export const ambiguousAliasWarningSchema = z.object({
  normalizedAlias: z.string(),
  matchingTags: z.array(z.object({ id: z.number(), name: z.string() }).readonly()).readonly(),
}).readonly();
export type AmbiguousAliasWarning = z.infer<typeof ambiguousAliasWarningSchema>;

export const tagKindSchema = z.enum(['builtin', 'custom', 'performer', 'seller', 'studio', 'series']);
export type TagKind = z.infer<typeof tagKindSchema>;

export const tagKindGroupSchema = z.enum(['all', 'performer', 'seller_studio', 'normal']);
export type TagKindGroup = z.infer<typeof tagKindGroupSchema>;

export const tagNameKindHintSchema = z.strictObject({
  name: z.string(),
  kind: tagKindSchema,
}).readonly();
export type TagNameKindHint = z.infer<typeof tagNameKindHintSchema>;

export const topTagGroupSchema = z.object({
  groupKey: z.string(),
  type: z.enum(['kind', 'category']),
  position: z.number(),
  colorSlot: z.number(),
  kindGroup: z.enum(['performer', 'seller_studio']).nullable(),
  tagId: z.number().nullable(),
  tagName: z.string().nullable(),
  tagCount: z.number(),
}).readonly();
export type TopTagGroup = z.infer<typeof topTagGroupSchema>;

export const topTagGroupListSchema = z.array(topTagGroupSchema);

export const tagRelationRefSchema = z.object({
  id: z.number(),
  name: z.string(),
  archived: z.boolean(),
}).readonly();
export type TagRelationRef = z.infer<typeof tagRelationRefSchema>;

export const tagSummarySchema = z.object({
  id: z.number(),
  name: z.string(),
  normalizedName: z.string(),
  shorthand: z.string().nullable(),
  aliases: z.array(z.string()).readonly(),
  mediaCount: z.number(),
  revision: z.number(),
  archived: z.boolean(),
  mergedIntoId: z.number().nullable(),
  kind: tagKindSchema.optional(),
  isCategory: z.boolean().optional(),
  topGroupKey: z.string().nullable().optional(),
  topGroupColorSlot: z.number().nullable().optional(),
  topGroupRank: z.number().nullable().optional(),
  topGroupNames: z.array(z.string()).readonly().optional(),
  parentIds: z.array(z.number()).readonly().optional(),
  childIds: z.array(z.number()).readonly().optional(),
  parents: z.array(tagRelationRefSchema).readonly().optional(),
  children: z.array(tagRelationRefSchema).readonly().optional(),
  activeDescendantCount: z.number().optional(),
}).readonly();
export type TagSummary = z.infer<typeof tagSummarySchema>;

export const listTagsInputSchema = z.object({
  query: z.string().optional(),
  tagIds: z.array(z.number()).readonly().optional(),
  kindGroup: tagKindGroupSchema.optional(),
  topGroupKey: z.string().optional(),
  limit: z.number().optional(),
  includeArchived: z.boolean().optional(),
}).readonly();
export type ListTagsInput = z.infer<typeof listTagsInputSchema>;

export const listTagsResultSchema = z.object({
  tags: z.array(tagSummarySchema).readonly(),
  ambiguousAliases: z.array(ambiguousAliasWarningSchema).readonly(),
}).readonly();
export type ListTagsResult = z.infer<typeof listTagsResultSchema>;

export const mediaTagChipSchema = z.object({
  id: z.number(),
  name: z.string(),
  shorthand: z.string().nullable(),
  kind: tagKindSchema.optional(),
  topGroupKey: z.string().nullable().optional(),
  topGroupColorSlot: z.number().nullable().optional(),
  topGroupRank: z.number().nullable().optional(),
  topGroupNames: z.array(z.string()).readonly().optional(),
  activeDescendantCount: z.number().optional(),
}).readonly();
export type MediaTagChip = z.infer<typeof mediaTagChipSchema>;

export const mediaSearchItemSchema = z.object({
  mediaId: z.string(),
  id: z.number(),
  rootId: z.string(),
  relativePath: z.string(),
  filename: z.string(),
  extension: z.string(),
  title: z.string().nullable(),
  catalogNumber: z.string().nullable(),
  mediaDate: z.string().nullable(),
  addedAt: z.string().nullable(),
  status: mediaFileStatusSchema,
  revision: z.number(),
  tags: z.array(mediaTagChipSchema).readonly(),
}).readonly();
export type MediaSearchItem = z.infer<typeof mediaSearchItemSchema>;

export const mediaDetailItemSchema = z.object({
  mediaId: z.string(),
  id: z.number(),
  rootId: z.string(),
  relativePath: z.string(),
  filename: z.string(),
  extension: z.string(),
  title: z.string().nullable(),
  catalogNumber: z.string().nullable(),
  catalogSource: z.string().nullable(),
  mediaDate: z.string().nullable(),
  dateSource: z.string().nullable(),
  addedAt: z.string().nullable(),
  status: mediaFileStatusSchema,
  revision: z.number(),
  tags: z.array(mediaTagChipSchema).readonly(),
  textFields: z.array(z.object({
    name: z.string(),
    value: z.string(),
    isMultiline: z.boolean(),
  }).readonly()).readonly(),
}).readonly();
export type MediaDetailItem = z.infer<typeof mediaDetailItemSchema>;

export const searchMediaInputSchema = z.object({
  text: z.string().optional(),
  catalogNumber: z.string().optional(),
  catalogMatchMode: catalogMatchModeSchema.optional(),
  tagIds: z.array(z.number()).readonly().optional(),
  tagNamesOrAliases: z.array(z.string()).readonly().optional(),
  untaggedOnly: z.boolean().optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
  sortBy: mediaSortFieldSchema.optional(),
  sortOrder: mediaSortOrderSchema.optional(),
  cursor: z.string().optional(),
  limit: z.number().optional(),
}).readonly();
export type SearchMediaInput = z.infer<typeof searchMediaInputSchema>;

export const searchMediaResultSchema = z.object({
  items: z.array(mediaSearchItemSchema).readonly(),
  nextCursor: z.string().nullable(),
  totalMatching: z.number(),
  elapsedMs: z.number(),
  resolvedTagIds: z.array(z.number()).readonly(),
  unresolvedTagQueries: z.array(z.string()).readonly(),
  ambiguousAliases: z.array(ambiguousAliasWarningSchema).readonly(),
}).readonly();
export type SearchMediaResult = z.infer<typeof searchMediaResultSchema>;

export const getMediaInputSchema = z.object({ mediaId: z.string() }).readonly();
export type GetMediaInput = z.infer<typeof getMediaInputSchema>;

export const getMediaResultSchema = mediaDetailItemSchema.nullable();

export const importTagStudioInputSchema = z.object({
  sourceDbPath: z.string().optional(),
  uncRoot: z.string().optional(),
  force: z.boolean().optional(),
}).readonly();
export type ImportTagStudioInput = z.infer<typeof importTagStudioInputSchema>;

export const importTagStudioResultSchema = z.object({
  ok: z.boolean(),
  status: z.enum(['succeeded', 'already_imported', 'failed']),
  message: z.string(),
  importedEntries: z.number(),
  skippedSidecarEntries: z.number(),
  importedTags: z.number(),
  importedMediaTags: z.number(),
  sourceSha256: z.string(),
}).readonly();
export type ImportTagStudioResult = z.infer<typeof importTagStudioResultSchema>;

// ---------------------------------------------------------------------------
// Tag & media mutations
// ---------------------------------------------------------------------------

export const mutationErrorCodeSchema = z.enum([
  'IN_PROGRESS',
  'INVALID_INPUT',
  'TAG_NOT_FOUND',
  'MEDIA_NOT_FOUND',
  'REVISION_CONFLICT',
  'TAG_NAME_CONFLICT',
  'ALIAS_CONFLICT',
  'ALIAS_NOT_FOUND',
  'BATCH_TOO_LARGE',
  'TAG_IN_USE',
  'MERGE_WOULD_CREATE_CYCLE',
  'TAG_PARENT_CYCLE',
  'TAG_PARENT_CONFLICT',
  'TAG_PARENT_NOT_FOUND',
  'TAG_ARCHIVED',
  'TAG_NOT_ARCHIVED',
  'READ_ONLY_DEGRADED',
  'INTERNAL_ERROR',
]);
export type MutationErrorCode = z.infer<typeof mutationErrorCodeSchema>;

export const mutationItemFailureSchema = z.object({
  mediaId: z.string().nullable(),
  tagId: z.number().nullable(),
  code: mutationErrorCodeSchema,
  message: z.string(),
}).readonly();
export type MutationItemFailure = z.infer<typeof mutationItemFailureSchema>;

export const mutationErrorSchema = z.object({
  ok: z.literal(false),
  code: mutationErrorCodeSchema,
  message: z.string(),
  failures: z.array(mutationItemFailureSchema).readonly(),
}).readonly();
export type MutationError = z.infer<typeof mutationErrorSchema>;

export const createTagInputSchema = z.object({ name: z.string() }).readonly();
export type CreateTagInput = z.infer<typeof createTagInputSchema>;

export const renameTagInputSchema = z.object({
  tagId: z.number(),
  name: z.string(),
  expectedRevision: z.number(),
}).readonly();
export type RenameTagInput = z.infer<typeof renameTagInputSchema>;

export const aliasInputSchema = z.object({
  tagId: z.number(),
  alias: z.string(),
  expectedRevision: z.number(),
}).readonly();
export type AliasInput = z.infer<typeof aliasInputSchema>;

export const tagParentInputSchema = z.object({
  tagId: z.number(),
  parentTagId: z.number(),
  expectedRevision: z.number(),
}).readonly();
export type TagParentInput = z.infer<typeof tagParentInputSchema>;

export const updateTagKindInputSchema = z.object({
  tagId: z.number(),
  kind: tagKindSchema,
  expectedRevision: z.number(),
}).readonly();
export type UpdateTagKindInput = z.infer<typeof updateTagKindInputSchema>;

export const setTagTopGroupInputSchema = z.object({
  tagId: z.number(),
  pinned: z.boolean(),
  expectedRevision: z.number(),
}).readonly();
export type SetTagTopGroupInput = z.infer<typeof setTagTopGroupInputSchema>;

export const reorderTopTagGroupsInputSchema = z.object({
  groupKeys: z.array(z.string()).readonly(),
}).readonly();
export type ReorderTopTagGroupsInput = z.infer<typeof reorderTopTagGroupsInputSchema>;

export const reorderTopTagGroupsSuccessSchema = z.object({
  ok: z.literal(true),
  groups: z.array(topTagGroupSchema).readonly(),
  mutationId: z.number(),
}).readonly();
export type ReorderTopTagGroupsSuccess = z.infer<typeof reorderTopTagGroupsSuccessSchema>;

export const reorderTopTagGroupsResultSchema = z.union([
  reorderTopTagGroupsSuccessSchema,
  mutationErrorSchema,
]);
export type ReorderTopTagGroupsResult = z.infer<typeof reorderTopTagGroupsResultSchema>;

export const bulkTagKindBackfillSourceSchema = z.enum(['performer_aliases', 'parent_descendants']);
export type BulkTagKindBackfillSource = z.infer<typeof bulkTagKindBackfillSourceSchema>;

export const bulkTagKindBackfillTargetKindSchema = z.enum(['performer', 'seller', 'studio']);
export type BulkTagKindBackfillTargetKind = z.infer<typeof bulkTagKindBackfillTargetKindSchema>;

export const previewBulkTagKindBackfillInputSchema = z.object({
  source: bulkTagKindBackfillSourceSchema,
  parentTagId: z.number().optional(),
  targetKind: bulkTagKindBackfillTargetKindSchema.optional(),
  includeNonCustom: z.boolean().optional(),
}).readonly();
export type PreviewBulkTagKindBackfillInput = z.infer<typeof previewBulkTagKindBackfillInputSchema>;

export const bulkTagKindBackfillChangeItemSchema = z.object({
  tagId: z.number(),
  name: z.string(),
  currentKind: tagKindSchema,
  targetKind: bulkTagKindBackfillTargetKindSchema,
  revision: z.number(),
  isPinnedTopGroup: z.boolean(),
}).readonly();
export type BulkTagKindBackfillChangeItem = z.infer<typeof bulkTagKindBackfillChangeItemSchema>;

export const bulkTagKindBackfillPreviewSuccessSchema = z.object({
  ok: z.literal(true),
  source: bulkTagKindBackfillSourceSchema,
  targetKind: bulkTagKindBackfillTargetKindSchema,
  parentTagId: z.number().nullable(),
  parentTagName: z.string().nullable(),
  includeNonCustom: z.boolean(),
  changes: z.array(bulkTagKindBackfillChangeItemSchema).readonly(),
  alreadyMatchingCount: z.number(),
  skippedNonCustomCount: z.number(),
  skippedArchivedCount: z.number(),
}).readonly();
export type BulkTagKindBackfillPreviewSuccess = z.infer<typeof bulkTagKindBackfillPreviewSuccessSchema>;

export const bulkTagKindBackfillPreviewResultSchema = z.union([
  bulkTagKindBackfillPreviewSuccessSchema,
  mutationErrorSchema,
]);
export type BulkTagKindBackfillPreviewResult = z.infer<typeof bulkTagKindBackfillPreviewResultSchema>;

export const bulkTagKindExpectedPriorKindSchema = z.object({
  tagId: z.number(),
  currentKind: tagKindSchema,
}).readonly();
export type BulkTagKindExpectedPriorKind = z.infer<typeof bulkTagKindExpectedPriorKindSchema>;

export const applyBulkTagKindBackfillInputSchema = z.object({
  source: bulkTagKindBackfillSourceSchema,
  parentTagId: z.number().optional(),
  targetKind: bulkTagKindBackfillTargetKindSchema.optional(),
  includeNonCustom: z.boolean().optional(),
  confirmedTagIds: z.array(z.number()).readonly().optional(),
  expectedPriorKinds: z.array(bulkTagKindExpectedPriorKindSchema).readonly().optional(),
}).readonly();
export type ApplyBulkTagKindBackfillInput = z.infer<typeof applyBulkTagKindBackfillInputSchema>;

export const applyBulkTagKindBackfillSuccessSchema = z.object({
  ok: z.literal(true),
  source: bulkTagKindBackfillSourceSchema,
  targetKind: bulkTagKindBackfillTargetKindSchema,
  parentTagId: z.number().nullable(),
  updatedCount: z.number(),
  updatedTagIds: z.array(z.number()).readonly(),
  alreadyMatchingCount: z.number(),
  skippedNonCustomCount: z.number(),
  skippedArchivedCount: z.number(),
  unpinnedTopGroupCount: z.number(),
  mutationId: z.number().nullable(),
}).readonly();
export type ApplyBulkTagKindBackfillSuccess = z.infer<typeof applyBulkTagKindBackfillSuccessSchema>;

export const applyBulkTagKindBackfillResultSchema = z.union([
  applyBulkTagKindBackfillSuccessSchema,
  mutationErrorSchema,
]);
export type ApplyBulkTagKindBackfillResult = z.infer<typeof applyBulkTagKindBackfillResultSchema>;

export const tagRevisionInputSchema = z.object({
  tagId: z.number(),
  expectedRevision: z.number(),
}).readonly();
export type TagRevisionInput = z.infer<typeof tagRevisionInputSchema>;

export const tagMutationSuccessSchema = z.object({
  ok: z.literal(true),
  tagId: z.number(),
  revision: z.number(),
  mutationId: z.number(),
}).readonly();
export type TagMutationSuccess = z.infer<typeof tagMutationSuccessSchema>;

export const tagMutationResultSchema = z.union([tagMutationSuccessSchema, mutationErrorSchema]);
export type TagMutationResult = z.infer<typeof tagMutationResultSchema>;

export const mediaRevisionExpectationSchema = z.object({
  mediaId: z.string(),
  revision: z.number(),
}).readonly();
export type MediaRevisionExpectation = z.infer<typeof mediaRevisionExpectationSchema>;

export const setMediaTagsInputSchema = z.object({
  mediaIds: z.array(z.string()).readonly(),
  addTagIds: z.array(z.number()).readonly().optional(),
  removeTagIds: z.array(z.number()).readonly().optional(),
  expectedMediaRevisions: z.array(mediaRevisionExpectationSchema).readonly().optional(),
}).readonly();
export type SetMediaTagsInput = z.infer<typeof setMediaTagsInputSchema>;

export const setMediaTagsSuccessSchema = z.object({
  ok: z.literal(true),
  mutationId: z.number(),
  mediaCount: z.number(),
  added: z.number(),
  removed: z.number(),
  unchanged: z.number(),
}).readonly();
export type SetMediaTagsSuccess = z.infer<typeof setMediaTagsSuccessSchema>;

export const setMediaTagsResultSchema = z.union([setMediaTagsSuccessSchema, mutationErrorSchema]);
export type SetMediaTagsResult = z.infer<typeof setMediaTagsResultSchema>;

export const previewMergeInputSchema = z.object({
  targetTagId: z.number(),
  sourceTagId: z.number(),
}).readonly();
export type PreviewMergeInput = z.infer<typeof previewMergeInputSchema>;

export const mergeTagsInputSchema = z.object({
  targetTagId: z.number(),
  sourceTagId: z.number(),
  expectedTargetRevision: z.number(),
  expectedSourceRevision: z.number(),
}).readonly();
export type MergeTagsInput = z.infer<typeof mergeTagsInputSchema>;

export const mergePreviewSuccessSchema = z.object({
  ok: z.literal(true),
  targetTagId: z.number(),
  sourceTagId: z.number(),
  targetRevision: z.number(),
  sourceRevision: z.number(),
  affectedMedia: z.number(),
  dedupedMedia: z.number(),
  aliasesMigrated: z.number(),
  aliasesConflicting: z.number(),
  parentEdgesMigrated: z.number(),
  parentEdgesDeduped: z.number(),
  performerAliasesMigrated: z.number().optional(),
  performerAliasesDeduped: z.number().optional(),
  wouldCreateCycle: z.boolean(),
}).readonly();
export type MergePreviewSuccess = z.infer<typeof mergePreviewSuccessSchema>;

export const mergePreviewResultSchema = z.union([mergePreviewSuccessSchema, mutationErrorSchema]);
export type MergePreviewResult = z.infer<typeof mergePreviewResultSchema>;

export const mergeTagsSuccessSchema = z.object({
  ok: z.literal(true),
  mutationId: z.number(),
  targetTagId: z.number(),
  targetRevision: z.number(),
  sourceTagId: z.number(),
  sourceRevision: z.number(),
  migratedMediaTags: z.number(),
  dedupedMediaTags: z.number(),
  aliasesMigrated: z.number(),
  aliasesDropped: z.number(),
  parentEdgesMigrated: z.number(),
  performerAliasesMigrated: z.number().optional(),
  performerAliasesDeduped: z.number().optional(),
}).readonly();
export type MergeTagsSuccess = z.infer<typeof mergeTagsSuccessSchema>;

export const mergeTagsResultSchema = z.union([mergeTagsSuccessSchema, mutationErrorSchema]);
export type MergeTagsResult = z.infer<typeof mergeTagsResultSchema>;

// ---------------------------------------------------------------------------
// Backup, degraded mode & mapping report export
// ---------------------------------------------------------------------------

export const backupKindSchema = z.enum(['daily', 'pre-migrate']);
export type BackupKind = z.infer<typeof backupKindSchema>;

export const managedBackupEntrySchema = z.object({
  filename: z.string(),
  path: z.string(),
  kind: backupKindSchema,
  size: z.number(),
  mtimeIso: z.string(),
}).readonly();
export type ManagedBackupEntry = z.infer<typeof managedBackupEntrySchema>;

export const degradedModeStateSchema = z.object({
  degraded: z.boolean(),
  reason: z.string().nullable(),
  schemaVersion: z.number(),
  supportedMaxVersion: z.number(),
  healthOk: z.boolean(),
  checkedAt: z.string(),
}).readonly();
export type DegradedModeState = z.infer<typeof degradedModeStateSchema>;

export const opsStatusSchema = z.object({
  localDataDir: z.string(),
  localDatabasePath: z.string(),
  backupDir: z.string(),
  nasBackupDir: z.string().nullable(),
  dailyRetentionCount: z.number(),
  preMigrateRetentionCount: z.number(),
  autoDailyBackup: z.boolean(),
  lastAutoBackupAt: z.string().nullable(),
  lastBackupSha256: z.string().nullable(),
  degradedState: degradedModeStateSchema,
  backups: z.array(managedBackupEntrySchema).readonly(),
}).readonly();
export type OpsStatus = z.infer<typeof opsStatusSchema>;

export const createBackupInputSchema = z.object({
  reason: z.enum(['manual', 'daily']).optional(),
}).readonly();
export type CreateBackupInput = z.infer<typeof createBackupInputSchema>;

export const createBackupResultSchema = z.object({
  ok: z.boolean(),
  backupPath: z.string().optional(),
  sha256: z.string().optional(),
  size: z.number().optional(),
  prunedCount: z.number().optional(),
  nasCopyPath: z.string().nullable().optional(),
  nasCopyWarning: z.string().nullable().optional(),
  error: z.string().optional(),
}).readonly();
export type CreateBackupResult = z.infer<typeof createBackupResultSchema>;

export const mappingReportFormatSchema = z.enum(['json', 'csv']);
export type MappingReportFormat = z.infer<typeof mappingReportFormatSchema>;

export const exportMappingReportInputSchema = z.object({ format: mappingReportFormatSchema }).readonly();
export type ExportMappingReportInput = z.infer<typeof exportMappingReportInputSchema>;

export const exportMappingReportResultSchema = z.object({
  ok: z.boolean(),
  format: mappingReportFormatSchema,
  filename: z.string(),
  mimeType: z.string(),
  rowCount: z.number(),
  sha256: z.string(),
  content: z.string(),
  error: z.string().optional(),
}).readonly();
export type ExportMappingReportResult = z.infer<typeof exportMappingReportResultSchema>;

// ---------------------------------------------------------------------------
// Ingestion & staging file operations
// ---------------------------------------------------------------------------

export const ingestionStateSchema = z.enum(['planned', 'reviewed', 'moving', 'indexed', 'failed']);
export type IngestionState = z.infer<typeof ingestionStateSchema>;

export const ingestionReviewDecisionSchema = z.enum(['pending', 'approved', 'rejected']);
export type IngestionReviewDecision = z.infer<typeof ingestionReviewDecisionSchema>;

export const stagingFileItemSchema = z.object({
  filename: z.string(),
  relativePath: z.string(),
  tempPath: z.string(),
  targetRelativePath: z.string(),
  fileSize: z.number(),
  mtimeIso: z.string(),
  catalogNumber: z.string().nullable(),
  manifestId: z.number().nullable(),
  state: ingestionStateSchema.nullable(),
  reviewDecision: ingestionReviewDecisionSchema.nullable(),
}).readonly();
export type StagingFileItem = z.infer<typeof stagingFileItemSchema>;

export const ingestionTagSchema = z.object({
  tagId: z.number().optional(),
  name: z.string(),
  kind: tagKindSchema.optional(),
}).readonly();
export type IngestionManifestTag = z.infer<typeof ingestionTagSchema>;

export const ingestionManifestSchema = z.object({
  id: z.number(),
  sourceId: z.string(),
  tempPath: z.string(),
  targetRootId: z.string(),
  targetRelativePath: z.string(),
  filename: z.string(),
  title: z.string().nullable(),
  catalogNumber: z.string().nullable(),
  mediaDate: z.string().nullable(),
  actresses: z.array(z.string()).readonly(),
  tags: z.array(ingestionTagSchema).readonly(),
  metadataSource: z.string().nullable(),
  checksumSha256: z.string(),
  fileSize: z.number(),
  state: ingestionStateSchema,
  reviewDecision: ingestionReviewDecisionSchema,
  lastError: z.string().nullable(),
  indexedMediaId: z.number().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).readonly();
export type IngestionManifest = z.infer<typeof ingestionManifestSchema>;

export const ingestionManifestListSchema = z.array(ingestionManifestSchema);

export const ingestionTaskOpSchema = z.enum(['fetch', 'commit', 'reconcile']);
export type IngestionTaskOp = z.infer<typeof ingestionTaskOpSchema>;

export const ingestionTaskStatusSchema = z.enum(['running', 'succeeded', 'failed', 'interrupted']);
export type IngestionTaskStatus = z.infer<typeof ingestionTaskStatusSchema>;

export const ingestionPhaseSchema = z.enum([
  'validation',
  'rename',
  'copy',
  'hash',
  'quick_check',
  'index',
  'cleanup',
]);
export type IngestionPhase = z.infer<typeof ingestionPhaseSchema>;

export const ingestionTaskSchema = z.object({
  id: z.number(),
  targetKey: z.string(),
  op: ingestionTaskOpSchema,
  status: ingestionTaskStatusSchema,
  phase: ingestionPhaseSchema,
  phaseStartedAt: z.string(),
  waitingWarning: z.boolean(),
  message: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
}).readonly();
export type IngestionTask = z.infer<typeof ingestionTaskSchema>;

export const ingestionTaskListSchema = z.array(ingestionTaskSchema);

export const scanStagingResultSchema = z.object({
  ok: z.boolean(),
  stagingDir: z.string(),
  targetRootId: z.string(),
  targetSubdir: z.string(),
  autoDateSubdir: z.boolean().optional(),
  elapsedMs: z.number(),
  files: z.array(stagingFileItemSchema).readonly(),
  manifests: z.array(ingestionManifestSchema).readonly(),
  error: z.string().optional(),
}).readonly();
export type ScanStagingResult = z.infer<typeof scanStagingResultSchema>;

export const metadataLookupCategorySchema = z.enum([
  'ok',
  'not_found',
  'auth_or_blocked',
  'rate_limited',
  'transient_http',
  'transient_network',
  'parse_error',
  'client_error',
  'no_code',
]);

export const fetchIngestionMetadataInputSchema = z.object({
  manifestId: z.number().optional(),
  relativePath: z.string().optional(),
}).readonly();
export type FetchIngestionMetadataInput = z.infer<typeof fetchIngestionMetadataInputSchema>;

export const fetchedMetadataCandidateSchema = z.object({
  ok: z.boolean(),
  provider: z.string().nullable(),
  category: metadataLookupCategorySchema,
  reason: z.string(),
  sourceUrl: z.string(),
  title: z.string().nullable(),
  writer: z.string().nullable(),
  actresses: z.array(z.string()).readonly(),
  mediaDate: z.string().nullable(),
  candidateTags: z.array(z.string()).readonly(),
  manifest: ingestionManifestSchema.nullable(),
}).readonly();
export type FetchedMetadataCandidate = z.infer<typeof fetchedMetadataCandidateSchema>;

export const reviewIngestionInputSchema = z.object({
  manifestId: z.number().optional(),
  relativePath: z.string().optional(),
  decision: z.enum(['approved', 'rejected']),
  title: z.string().optional(),
  catalogNumber: z.string().optional(),
  mediaDate: z.string().optional(),
  tagIds: z.array(z.number()).readonly().optional(),
  newTagNames: z.array(z.string()).readonly().optional(),
  newTagKinds: z.array(tagNameKindHintSchema).readonly().optional(),
}).readonly();
export type ReviewIngestionInput = z.infer<typeof reviewIngestionInputSchema>;

export const reviewIngestionResultSchema = z.object({
  ok: z.boolean(),
  code: z.union([mutationErrorCodeSchema, z.literal('MANIFEST_NOT_FOUND')]).optional(),
  message: z.string().optional(),
  manifest: ingestionManifestSchema.nullable().optional(),
}).readonly();
export type ReviewIngestionResult = z.infer<typeof reviewIngestionResultSchema>;

export const commitIngestionInputSchema = z.object({ manifestId: z.number() }).readonly();
export type CommitIngestionInput = z.infer<typeof commitIngestionInputSchema>;

export const commitIngestionResultSchema = z.object({
  ok: z.boolean(),
  activeTask: ingestionTaskSchema.optional(),
  code: z.union([
    z.enum([
      'REVIEW_REQUIRED',
      'PERFORMER_REVIEW_REQUIRED',
      'READ_ONLY_DEGRADED',
      'MANIFEST_NOT_FOUND',
      'MOVE_FAILED',
      'INDEX_FAILED',
      'CHECKSUM_MISMATCH',
      'IN_PROGRESS',
    ]),
    mediaActionErrorCodeSchema,
  ]).optional(),
  message: z.string(),
  idempotentReplay: z.boolean().optional(),
  mediaId: z.number().nullable().optional(),
  warning: z.string().nullable().optional(),
  manifest: ingestionManifestSchema.nullable().optional(),
}).readonly();
export type CommitIngestionResult = z.infer<typeof commitIngestionResultSchema>;

export const reconcileIngestionResultSchema = z.object({
  ok: z.boolean(),
  activeTask: ingestionTaskSchema.optional(),
  reconciledCount: z.number(),
  copiedNotDeletedFixed: z.number(),
  movedNotIndexedFixed: z.number(),
  indexedButMissingMarked: z.number(),
  errors: z.array(z.string()).readonly(),
  manifests: z.array(ingestionManifestSchema).readonly(),
}).readonly();
export type ReconcileIngestionResult = z.infer<typeof reconcileIngestionResultSchema>;

export const openStagingFileInputSchema = z.object({ relativePath: z.string() }).readonly();
export type OpenStagingFileInput = z.infer<typeof openStagingFileInputSchema>;

export const deleteStagingFileErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'MANIFEST_NOT_FOUND',
  'PATH_MISMATCH',
  'PATH_TRAVERSAL_REJECTED',
  'INVALID_UNC_ROOT',
  'ALREADY_INDEXED',
  'IN_PROGRESS',
  'FILE_NOT_FOUND',
  'FILE_CHANGED',
  'READ_ONLY_DEGRADED',
  'TRASH_MOVE_FAILED',
]);
export type DeleteStagingFileErrorCode = z.infer<typeof deleteStagingFileErrorCodeSchema>;

export const deleteStagingFileInputSchema = z.object({
  manifestId: z.number().optional(),
  relativePath: z.string().optional(),
  expectedFileSize: z.number(),
}).readonly();
export type DeleteStagingFileInput = z.infer<typeof deleteStagingFileInputSchema>;

export const deleteStagingFileResultSchema = z.object({
  ok: z.boolean(),
  code: deleteStagingFileErrorCodeSchema.optional(),
  message: z.string(),
  deletedManifestId: z.number().nullable().optional(),
  trashRelativePath: z.string().optional(),
  fileSize: z.number().optional(),
}).readonly();
export type DeleteStagingFileResult = z.infer<typeof deleteStagingFileResultSchema>;

// ---------------------------------------------------------------------------
// Indexed media file operations (strict inputs: reject unknown raw paths)
// ---------------------------------------------------------------------------

export const moveMediaErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'INVALID_TARGET_SUBDIR',
  'MEDIA_NOT_FOUND',
  'REVISION_CONFLICT',
  'SAME_TARGET',
  'TARGET_EXISTS',
  'UNMAPPED_ROOT',
  'DISABLED_ROOT',
  'INVALID_UNC_ROOT',
  'INVALID_RELATIVE_PATH',
  'PATH_TRAVERSAL_REJECTED',
  'FILE_NOT_FOUND',
  'IN_PROGRESS',
  'READ_ONLY_DEGRADED',
  'MOVE_FAILED',
]);
export type MoveMediaErrorCode = z.infer<typeof moveMediaErrorCodeSchema>;

export const moveMediaInputSchema = z.strictObject({
  mediaId: z.string(),
  targetSubdir: z.string(),
  expectedRevision: z.number(),
}).readonly();
export type MoveMediaInput = z.infer<typeof moveMediaInputSchema>;

export const moveMediaResultSchema = z.object({
  ok: z.boolean(),
  code: moveMediaErrorCodeSchema.optional(),
  message: z.string(),
  mediaId: z.string().optional(),
  rootId: z.string().optional(),
  previousRelativePath: z.string().optional(),
  relativePath: z.string().optional(),
  revision: z.number().optional(),
  mutationId: z.number().optional(),
}).readonly();
export type MoveMediaResult = z.infer<typeof moveMediaResultSchema>;

export const deleteMediaErrorCodeSchema = z.enum([
  'INVALID_INPUT',
  'MEDIA_NOT_FOUND',
  'REVISION_CONFLICT',
  'UNMAPPED_ROOT',
  'DISABLED_ROOT',
  'INVALID_UNC_ROOT',
  'INVALID_RELATIVE_PATH',
  'PATH_TRAVERSAL_REJECTED',
  'FILE_NOT_FOUND',
  'FILE_EXISTS_ON_DISK',
  'NAS_OFFLINE_OR_TIMEOUT',
  'IN_PROGRESS',
  'READ_ONLY_DEGRADED',
  'TRASH_MOVE_FAILED',
]);
export type DeleteMediaErrorCode = z.infer<typeof deleteMediaErrorCodeSchema>;

export const deleteMediaInputSchema = z.strictObject({
  mediaId: z.string(),
  expectedRevision: z.number(),
  purgeMissing: z.boolean().optional(),
}).readonly();
export type DeleteMediaInput = z.infer<typeof deleteMediaInputSchema>;

export const deleteMediaResultSchema = z.object({
  ok: z.boolean(),
  code: deleteMediaErrorCodeSchema.optional(),
  message: z.string(),
  mediaId: z.string().optional(),
  deletedTagCount: z.number().optional(),
  trashRelativePath: z.string().optional(),
  fileSize: z.number().optional(),
  purgedMissing: z.boolean().optional(),
  mutationId: z.number().optional(),
}).readonly();
export type DeleteMediaResult = z.infer<typeof deleteMediaResultSchema>;

// ---------------------------------------------------------------------------
// Performer alias & review queue
// ---------------------------------------------------------------------------

export const performerAliasPolicySchema = z.enum(['auto', 'always_ask']);
export type PerformerAliasPolicy = z.infer<typeof performerAliasPolicySchema>;

export const performerReviewReasonSchema = z.enum(['unknown', 'ambiguous', 'archived_target']);
export type PerformerReviewReason = z.infer<typeof performerReviewReasonSchema>;

export const performerReviewStatusSchema = z.enum(['pending', 'resolved', 'skipped']);
export type PerformerReviewStatus = z.infer<typeof performerReviewStatusSchema>;

export const performerResolutionModeSchema = z.enum(['bind_existing', 'create_performer_tag', 'skip']);
export type PerformerResolutionMode = z.infer<typeof performerResolutionModeSchema>;

export const performerAliasRecordSchema = z.object({
  id: z.number(),
  normalizedName: z.string(),
  rawAlias: z.string(),
  tagId: z.number(),
  tagName: z.string(),
  tagKind: z.string(),
  targetArchived: z.boolean(),
  needsRemediation: z.boolean(),
  policy: performerAliasPolicySchema,
  isAmbiguous: z.boolean(),
  note: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).readonly();
export type PerformerAliasRecord = z.infer<typeof performerAliasRecordSchema>;

export const performerAliasListSchema = z.array(performerAliasRecordSchema);

export const performerCandidateTagSchema = z.object({
  id: z.number(),
  name: z.string(),
  kind: z.string(),
}).readonly();
export type PerformerCandidateTag = z.infer<typeof performerCandidateTagSchema>;

export const performerReviewItemSchema = z.object({
  id: z.number(),
  manifestId: z.number().nullable(),
  manifestFilename: z.string().nullable(),
  mediaId: z.number().nullable(),
  rawName: z.string(),
  normalizedName: z.string(),
  reason: performerReviewReasonSchema,
  candidateTags: z.array(performerCandidateTagSchema).readonly(),
  status: performerReviewStatusSchema,
  resolutionMode: performerResolutionModeSchema.nullable(),
  resolvedTagId: z.number().nullable(),
  resolvedTagName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).readonly();
export type PerformerReviewItem = z.infer<typeof performerReviewItemSchema>;

export const performerReviewListSchema = z.array(performerReviewItemSchema);

export const performerPreviewEntrySchema = z.object({
  reviewId: z.number().nullable(),
  rawName: z.string(),
  normalizedName: z.string(),
  tagId: z.number(),
  tagName: z.string(),
  source: z.enum(['performer-rule', 'manual']),
  confidence: z.number().nullable(),
  resolutionMode: performerResolutionModeSchema.nullable(),
  alreadyManual: z.boolean(),
}).readonly();
export type PerformerPreviewEntry = z.infer<typeof performerPreviewEntrySchema>;

export const performerSkippedEntrySchema = z.object({
  reviewId: z.number(),
  rawName: z.string(),
  normalizedName: z.string(),
}).readonly();
export type PerformerSkippedEntry = z.infer<typeof performerSkippedEntrySchema>;

export const normalTagPreviewEntrySchema = z.object({
  rawName: z.string(),
  matchedTagId: z.number().nullable(),
  matchedTagName: z.string().nullable(),
  matchedVia: z.enum(['name', 'alias', 'new']),
  kind: tagKindSchema.optional(),
}).readonly();
export type NormalTagPreviewEntry = z.infer<typeof normalTagPreviewEntrySchema>;

export const normalTagPreviewListSchema = z.array(normalTagPreviewEntrySchema);

export const previewTagNamesInputSchema = z.object({ names: z.array(z.string()).readonly() }).readonly();
export type PreviewTagNamesInput = z.infer<typeof previewTagNamesInputSchema>;

export const previewManifestPerformersInputSchema = z.object({ manifestId: z.number() }).readonly();
export type PreviewManifestPerformersInput = z.infer<typeof previewManifestPerformersInputSchema>;

export const manifestPerformerPreviewSchema = z.object({
  manifestId: z.number(),
  canCommit: z.boolean(),
  autoMatched: z.array(performerPreviewEntrySchema).readonly(),
  humanResolved: z.array(performerPreviewEntrySchema).readonly(),
  skipped: z.array(z.string()).readonly(),
  skippedEntries: z.array(performerSkippedEntrySchema).readonly(),
  pendingReview: z.array(performerReviewItemSchema).readonly(),
  normalTags: z.array(normalTagPreviewEntrySchema).readonly(),
}).readonly();
export type ManifestPerformerPreview = z.infer<typeof manifestPerformerPreviewSchema>;

export const upsertPerformerAliasInputSchema = z.object({
  rawAlias: z.string(),
  tagId: z.number(),
  policy: performerAliasPolicySchema.optional(),
  note: z.string().optional(),
}).readonly();
export type UpsertPerformerAliasInput = z.infer<typeof upsertPerformerAliasInputSchema>;

export const upsertPerformerAliasResultSchema = z.object({
  ok: z.boolean(),
  code: mutationErrorCodeSchema.optional(),
  message: z.string().optional(),
  alias: performerAliasRecordSchema.nullable().optional(),
}).readonly();
export type UpsertPerformerAliasResult = z.infer<typeof upsertPerformerAliasResultSchema>;

export const deletePerformerAliasInputSchema = z.object({ aliasId: z.number() }).readonly();
export type DeletePerformerAliasInput = z.infer<typeof deletePerformerAliasInputSchema>;

export const deletePerformerAliasResultSchema = z.object({
  ok: z.boolean(),
  code: mutationErrorCodeSchema.optional(),
  message: z.string().optional(),
}).readonly();
export type DeletePerformerAliasResult = z.infer<typeof deletePerformerAliasResultSchema>;

export const listPerformerReviewInputSchema = z.object({
  status: z.enum(['pending', 'resolved', 'skipped', 'all']).optional(),
  manifestId: z.number().optional(),
}).readonly();
export type ListPerformerReviewInput = z.infer<typeof listPerformerReviewInputSchema>;

export const resolvePerformerReviewInputSchema = z.object({
  reviewId: z.number().optional(),
  manifestId: z.number().optional(),
  rawName: z.string().optional(),
  mode: performerResolutionModeSchema,
  tagId: z.number().optional(),
  newTagName: z.string().optional(),
  rememberRule: z.boolean().optional(),
  rulePolicy: performerAliasPolicySchema.optional(),
}).readonly();
export type ResolvePerformerReviewInput = z.infer<typeof resolvePerformerReviewInputSchema>;

export const resolvePerformerReviewResultSchema = z.object({
  ok: z.boolean(),
  code: z.union([mutationErrorCodeSchema, z.literal('REVIEW_NOT_FOUND')]).optional(),
  message: z.string().optional(),
  item: performerReviewItemSchema.nullable().optional(),
  createdTagId: z.number().nullable().optional(),
}).readonly();
export type ResolvePerformerReviewResult = z.infer<typeof resolvePerformerReviewResultSchema>;

export const promotePerformerTagInputSchema = z.object({
  mediaId: z.string(),
  tagId: z.number(),
}).readonly();
export type PromotePerformerTagInput = z.infer<typeof promotePerformerTagInputSchema>;

export const promotePerformerTagResultSchema = z.object({
  ok: z.boolean(),
  code: mutationErrorCodeSchema.optional(),
  message: z.string().optional(),
  promoted: z.boolean().optional(),
}).readonly();
export type PromotePerformerTagResult = z.infer<typeof promotePerformerTagResultSchema>;

// ---------------------------------------------------------------------------
// Metadata backfill (strict inputs)
// ---------------------------------------------------------------------------

export const backfillPerformerAutoMatchSchema = z.object({
  rawName: z.string(),
  normalizedName: z.string(),
  tagId: z.number(),
  tagName: z.string(),
  alreadyAssigned: z.boolean(),
  alreadyManual: z.boolean(),
}).readonly();
export type BackfillPerformerAutoMatch = z.infer<typeof backfillPerformerAutoMatchSchema>;

export const backfillPerformerPendingSchema = z.object({
  rawName: z.string(),
  normalizedName: z.string(),
  reason: performerReviewReasonSchema,
  candidateTags: z.array(performerCandidateTagSchema).readonly(),
}).readonly();
export type BackfillPerformerPending = z.infer<typeof backfillPerformerPendingSchema>;

export const backfillPerformerEvaluationSchema = z.object({
  autoMatched: z.array(backfillPerformerAutoMatchSchema).readonly(),
  pending: z.array(backfillPerformerPendingSchema).readonly(),
}).readonly();
export type BackfillPerformerEvaluation = z.infer<typeof backfillPerformerEvaluationSchema>;

export const fetchBackfillMetadataInputSchema = z.strictObject({
  mediaId: z.string(),
  catalogCodeOverride: z.string().optional(),
}).readonly();
export type FetchBackfillMetadataInput = z.infer<typeof fetchBackfillMetadataInputSchema>;

export const backfillRemoteMetadataSchema = z.object({
  title: z.string().nullable(),
  writer: z.string().nullable(),
  mediaDate: z.string().nullable(),
  actresses: z.array(z.string()).readonly(),
  candidateTags: z.array(z.string()).readonly(),
}).readonly();
export type BackfillRemoteMetadata = z.infer<typeof backfillRemoteMetadataSchema>;

export const backfillSuggestedFieldsSchema = z.object({
  title: z.string().nullable(),
  catalogNumber: z.string().nullable(),
  mediaDate: z.string().nullable(),
}).readonly();
export type BackfillSuggestedFields = z.infer<typeof backfillSuggestedFieldsSchema>;

export const fetchBackfillMetadataResultSchema = z.object({
  ok: z.boolean(),
  code: z.enum(['INVALID_INPUT', 'MEDIA_NOT_FOUND', 'PATH_TRAVERSAL_REJECTED', 'REVISION_CONFLICT']).optional(),
  category: metadataLookupCategorySchema,
  reason: z.string(),
  provider: z.string().nullable(),
  sourceUrl: z.string(),
  resolvedCode: z.string().nullable(),
  media: getMediaResultSchema,
  remote: backfillRemoteMetadataSchema.nullable(),
  suggested: backfillSuggestedFieldsSchema.nullable(),
  candidateTagPreviews: z.array(normalTagPreviewEntrySchema).readonly(),
  performers: backfillPerformerEvaluationSchema,
}).readonly();
export type FetchBackfillMetadataResult = z.infer<typeof fetchBackfillMetadataResultSchema>;

export const backfillPerformerDecisionSchema = z.union([
  z.strictObject({
    rawName: z.string(),
    mode: z.literal('auto'),
    tagId: z.number(),
  }).readonly(),
  z.strictObject({
    rawName: z.string(),
    mode: z.literal('bind_existing'),
    tagId: z.number(),
    rememberRule: z.boolean().optional(),
    rulePolicy: performerAliasPolicySchema.optional(),
  }).readonly(),
  z.strictObject({
    rawName: z.string(),
    mode: z.literal('create_performer_tag'),
    newTagName: z.string().optional(),
    rememberRule: z.boolean().optional(),
    rulePolicy: performerAliasPolicySchema.optional(),
  }).readonly(),
  z.strictObject({
    rawName: z.string(),
    mode: z.literal('skip'),
  }).readonly(),
]);
export type BackfillPerformerDecision = z.infer<typeof backfillPerformerDecisionSchema>;

export const applyMediaBackfillInputSchema = z.strictObject({
  mediaId: z.string(),
  expectedRevision: z.number(),
  provider: z.string().nullable().optional(),
  sourceUrl: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  mediaDate: z.string().nullable().optional(),
  catalogNumber: z.string().nullable().optional(),
  addTagIds: z.array(z.number()).readonly().optional(),
  addTagNames: z.array(z.string()).readonly().optional(),
  addTagKinds: z.array(tagNameKindHintSchema).readonly().optional(),
  performerDecisions: z.array(backfillPerformerDecisionSchema).readonly().optional(),
}).readonly();
export type ApplyMediaBackfillInput = z.infer<typeof applyMediaBackfillInputSchema>;

export const applyMediaBackfillSuccessSchema = z.object({
  ok: z.literal(true),
  mutationId: z.number(),
  mediaId: z.string(),
  revision: z.number(),
  addedTagCount: z.number(),
  createdTagIds: z.array(z.number()).readonly(),
  rememberedAliases: z.number(),
  media: mediaDetailItemSchema,
}).readonly();
export type ApplyMediaBackfillSuccess = z.infer<typeof applyMediaBackfillSuccessSchema>;

export const applyMediaBackfillResultSchema = z.union([applyMediaBackfillSuccessSchema, mutationErrorSchema]);
export type ApplyMediaBackfillResult = z.infer<typeof applyMediaBackfillResultSchema>;

// ---------------------------------------------------------------------------
// Metadata scraped-tag blacklist (SQLite single source of truth)
// ---------------------------------------------------------------------------

export const tagBlacklistEntrySchema = z.object({
  id: z.number(),
  rawName: z.string(),
  normalizedName: z.string(),
  createdAt: z.string(),
}).readonly();
export type TagBlacklistEntry = z.infer<typeof tagBlacklistEntrySchema>;

export const tagBlacklistEntryListSchema = z.array(tagBlacklistEntrySchema);

export const addTagBlacklistInputSchema = z.strictObject({
  names: z.array(z.string()).readonly(),
}).readonly();
export type AddTagBlacklistInput = z.infer<typeof addTagBlacklistInputSchema>;

export const addTagBlacklistResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    added: z.array(tagBlacklistEntrySchema).readonly(),
    addedCount: z.number(),
    alreadyPresentCount: z.number(),
    entries: z.array(tagBlacklistEntrySchema).readonly(),
  }).readonly(),
  z.object({
    ok: z.literal(false),
    code: z.enum(['INVALID_INPUT', 'READ_ONLY_DEGRADED', 'INTERNAL_ERROR']),
    message: z.string(),
  }).readonly(),
]);
export type AddTagBlacklistResult = z.infer<typeof addTagBlacklistResultSchema>;

export const removeTagBlacklistInputSchema = z.strictObject({
  id: z.number().optional(),
  rawName: z.string().optional(),
}).readonly();
export type RemoveTagBlacklistInput = z.infer<typeof removeTagBlacklistInputSchema>;

export const removeTagBlacklistResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    removedCount: z.number(),
    entries: z.array(tagBlacklistEntrySchema).readonly(),
  }).readonly(),
  z.object({
    ok: z.literal(false),
    code: z.enum(['INVALID_INPUT', 'READ_ONLY_DEGRADED', 'INTERNAL_ERROR']),
    message: z.string(),
  }).readonly(),
]);
export type RemoveTagBlacklistResult = z.infer<typeof removeTagBlacklistResultSchema>;

export const clearTagBlacklistResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    removedCount: z.number(),
    entries: z.array(tagBlacklistEntrySchema).readonly(),
  }).readonly(),
  z.object({
    ok: z.literal(false),
    code: z.enum(['READ_ONLY_DEGRADED', 'INTERNAL_ERROR']),
    message: z.string(),
  }).readonly(),
]);
export type ClearTagBlacklistResult = z.infer<typeof clearTagBlacklistResultSchema>;

export const archiveAndBlacklistTagInputSchema = z.strictObject({
  tagId: z.number(),
  expectedRevision: z.number(),
  detachFromMedia: z.boolean().optional(),
}).readonly();
export type ArchiveAndBlacklistTagInput = z.infer<typeof archiveAndBlacklistTagInputSchema>;

export const archiveAndBlacklistTagSuccessSchema = z.object({
  ok: z.literal(true),
  mutationId: z.number(),
  tagId: z.number(),
  revision: z.number(),
  detachedMediaCount: z.number(),
  addedToBlacklist: z.boolean(),
  entries: z.array(tagBlacklistEntrySchema).readonly(),
}).readonly();
export type ArchiveAndBlacklistTagSuccess = z.infer<typeof archiveAndBlacklistTagSuccessSchema>;

export const archiveAndBlacklistTagResultSchema = z.union([
  archiveAndBlacklistTagSuccessSchema,
  mutationErrorSchema,
]);
export type ArchiveAndBlacklistTagResult = z.infer<typeof archiveAndBlacklistTagResultSchema>;

// ---------------------------------------------------------------------------
// Single-source Remote RPC contract registry (all 55 @Remote methods)
// ---------------------------------------------------------------------------

export interface RemoteParamContract<S extends ZodType = ZodType> {
  readonly name: string;
  readonly description?: string;
  readonly optional?: true;
  readonly schema: S;
  readonly tsType: string;
  readonly symbol?: string;
}

export interface RemoteResultContract<S extends ZodType = ZodType> {
  readonly schema: S;
  readonly tsType: string;
  readonly symbol?: string;
  readonly description?: string;
  readonly jsonSchemaError?: string;
}

export interface RemoteMethodContract<
  P extends RemoteParamContract | undefined = RemoteParamContract | undefined,
  R extends RemoteResultContract = RemoteResultContract,
> {
  readonly description: string;
  readonly param?: P;
  readonly result: R;
}

export const MEDIA_LIBRARY_REMOTE_CONTRACT = {
  spikeStatus: {
    description: 'Read Host runtime diagnostics, local non-SMB SQLite paths, and M1 test items.',
    result: { schema: spikeStatusSchema, tsType: 'SpikeStatus' },
  },
  getLibraryOverview: {
    description: 'Read local SQLite database overview, counts, and last import summary.',
    result: { schema: libraryOverviewSchema, tsType: 'LibraryOverview' },
  },
  listTags: {
    description: 'List or search tags by name, shorthand, or alias.',
    param: { name: 'input', description: 'Tag filter parameters.', optional: true, schema: listTagsInputSchema.optional(), tsType: 'ListTagsInput' },
    result: { schema: listTagsResultSchema, tsType: 'ListTagsResult' },
  },
  searchMedia: {
    description: 'Search imported media by text, catalog number, date range, and multi-tag AND filters with stable keyset pagination.',
    param: { name: 'input', description: 'Search filter and cursor parameters.', optional: true, schema: searchMediaInputSchema.optional(), tsType: 'SearchMediaInput' },
    result: { schema: searchMediaResultSchema, tsType: 'SearchMediaResult' },
  },
  getMedia: {
    description: 'Get full details for a single media item by its mediaId.',
    param: { name: 'input', description: 'Media lookup input.', schema: getMediaInputSchema, tsType: 'GetMediaInput' },
    result: { schema: getMediaResultSchema, tsType: 'MediaDetailItem | null', symbol: 'MediaDetailItem' },
  },
  importTagStudioCopy: {
    description: 'Import a read-only TagStudio ts_library.sqlite copy into the local SQLite database.',
    param: { name: 'input', description: 'Optional import parameters.', optional: true, schema: importTagStudioInputSchema.optional(), tsType: 'ImportTagStudioInput' },
    result: { schema: importTagStudioResultSchema, tsType: 'ImportTagStudioResult' },
  },
  openMedia: {
    description: 'Open a media item by its allowlisted mediaId in the default Windows media player.',
    param: { name: 'mediaId', description: 'Registered media item identifier.', schema: mediaIdSchema, tsType: 'string' },
    result: { schema: mediaActionResultSchema, tsType: 'MediaActionResult' },
  },
  revealMedia: {
    description: 'Reveal and highlight a media item by its allowlisted mediaId in Windows Explorer.',
    param: { name: 'mediaId', description: 'Registered media item identifier.', schema: mediaIdSchema, tsType: 'string' },
    result: { schema: mediaActionResultSchema, tsType: 'MediaActionResult' },
  },
  probeMedia: {
    description: 'Probe whether an allowlisted media item exists on disk and refresh its indexed/missing status without launching the player.',
    param: { name: 'mediaId', description: 'Registered media item identifier.', schema: mediaIdSchema, tsType: 'string' },
    result: { schema: mediaActionResultSchema, tsType: 'MediaActionResult' },
  },
  moveMedia: {
    description: 'Move a single indexed video file to a non-empty subdirectory under its allowlisted media root.',
    param: { name: 'input', description: 'Media id, target subdirectory under root, and expected revision.', schema: moveMediaInputSchema, tsType: 'MoveMediaInput' },
    result: { schema: moveMediaResultSchema, tsType: 'MoveMediaResult' },
  },
  deleteMedia: {
    description: 'Soft-delete a single indexed video file into <root>/.trash (or purge an already-missing catalog record when purgeMissing is true).',
    param: { name: 'input', description: 'Media id, expected revision, and optional purgeMissing flag.', schema: deleteMediaInputSchema, tsType: 'DeleteMediaInput' },
    result: { schema: deleteMediaResultSchema, tsType: 'DeleteMediaResult' },
  },
  createTag: {
    description: 'Create a custom tag (name is trimmed; normalized-name collisions return TAG_NAME_CONFLICT).',
    param: { name: 'input', description: 'New tag name.', schema: createTagInputSchema, tsType: 'CreateTagInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  renameTag: {
    description: 'Rename a tag using optimistic revision checking.',
    param: { name: 'input', description: 'Tag id, new name and expected revision.', schema: renameTagInputSchema, tsType: 'RenameTagInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  addAlias: {
    description: "Add an alias to a tag; clashes with other tags' names or aliases return ALIAS_CONFLICT.",
    param: { name: 'input', description: 'Tag id, alias text and expected revision.', schema: aliasInputSchema, tsType: 'AliasInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  removeAlias: {
    description: 'Remove an alias from a tag using optimistic revision checking.',
    param: { name: 'input', description: 'Tag id, alias text and expected revision.', schema: aliasInputSchema, tsType: 'AliasInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  addTagParent: {
    description: 'Attach a direct parent tag edge in tag_parents with optimistic revision checking and in-transaction DAG cycle rejection.',
    param: { name: 'input', description: 'Child tag id, parent tag id, and expected child revision.', schema: tagParentInputSchema, tsType: 'TagParentInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  removeTagParent: {
    description: 'Remove a direct parent tag edge from tag_parents with optimistic revision checking.',
    param: { name: 'input', description: 'Child tag id, parent tag id, and expected child revision.', schema: tagParentInputSchema, tsType: 'TagParentInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  updateTagKind: {
    description: 'Update a single tag kind (builtin/custom/performer/seller/studio/series) with optimistic revision checking.',
    param: { name: 'input', description: 'Tag id, target kind, and expected revision.', schema: updateTagKindInputSchema, tsType: 'UpdateTagKindInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  listTopTagGroups: {
    description: 'List ordered top-level tag display groups (structural kind groups and user-pinned category parent tags).',
    result: { schema: topTagGroupListSchema, tsType: 'TopTagGroup[]' },
  },
  setTagTopGroup: {
    description: 'Pin or unpin a normal tag as a top-level display category group (updates tags.is_category and top_tag_groups).',
    param: { name: 'input', description: 'Tag id, pinned boolean, and expected revision.', schema: setTagTopGroupInputSchema, tsType: 'SetTagTopGroupInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  reorderTopTagGroups: {
    description: 'Atomically persist the display priority order of top-level tag groups.',
    param: { name: 'input', description: 'Ordered list of all active top-level group keys.', schema: reorderTopTagGroupsInputSchema, tsType: 'ReorderTopTagGroupsInput' },
    result: { schema: reorderTopTagGroupsResultSchema, tsType: 'ReorderTopTagGroupsResult' },
  },
  previewBulkTagKindBackfill: {
    description: 'Read-only preview of bulk tags.kind backfill by performer_aliases or active descendants of a legacy parent tag.',
    param: { name: 'input', description: 'Backfill source, optional legacy parentTagId, targetKind, and includeNonCustom flag.', schema: previewBulkTagKindBackfillInputSchema, tsType: 'PreviewBulkTagKindBackfillInput' },
    result: { schema: bulkTagKindBackfillPreviewResultSchema, tsType: 'BulkTagKindBackfillPreviewResult' },
  },
  applyBulkTagKindBackfill: {
    description: 'Atomically apply previewed bulk tags.kind backfill while preserving legacy parent tags and tag_parents edges.',
    param: { name: 'input', description: 'Backfill source, targetKind, optional parentTagId, confirmedTagIds, and expectedPriorKinds.', schema: applyBulkTagKindBackfillInputSchema, tsType: 'ApplyBulkTagKindBackfillInput' },
    result: { schema: applyBulkTagKindBackfillResultSchema, tsType: 'ApplyBulkTagKindBackfillResult' },
  },
  setMediaTags: {
    description: 'Atomically add and/or remove tags on up to 200 media items by mediaId and tagId.',
    param: { name: 'input', description: 'Media ids, tag ids to add and remove.', schema: setMediaTagsInputSchema, tsType: 'SetMediaTagsInput' },
    result: { schema: setMediaTagsResultSchema, tsType: 'SetMediaTagsResult' },
  },
  previewMerge: {
    description: 'Read-only impact preview of merging tag B (source) into tag A (target).',
    param: { name: 'input', description: 'Target (A) and source (B) tag ids.', schema: previewMergeInputSchema, tsType: 'PreviewMergeInput' },
    result: { schema: mergePreviewResultSchema, tsType: 'MergePreviewResult' },
  },
  mergeTags: {
    description: 'Merge tag B (source) into tag A (target) atomically; B is archived, never deleted.',
    param: { name: 'input', description: 'Target and source tag ids with the previewed revisions.', schema: mergeTagsInputSchema, tsType: 'MergeTagsInput' },
    result: { schema: mergeTagsResultSchema, tsType: 'MergeTagsResult' },
  },
  archiveTag: {
    description: 'Archive a tag non-destructively (existing associations and search stay readable).',
    param: { name: 'input', description: 'Tag id and expected revision.', schema: tagRevisionInputSchema, tsType: 'TagRevisionInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  restoreTag: {
    description: 'Restore an archived tag.',
    param: { name: 'input', description: 'Tag id and expected revision.', schema: tagRevisionInputSchema, tsType: 'TagRevisionInput' },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  getOpsStatus: {
    description: 'Read backup retention, degraded-mode status, and managed backup inventory.',
    result: { schema: opsStatusSchema, tsType: 'OpsStatus' },
  },
  createBackup: {
    description: 'Create a verified online SQLite backup and prune excess old plugin backups.',
    param: { name: 'input', description: 'Optional backup reason.', optional: true, schema: createBackupInputSchema.optional(), tsType: 'CreateBackupInput' },
    result: { schema: createBackupResultSchema, tsType: 'CreateBackupResult' },
  },
  exportMappingReport: {
    description: 'Export a portable JSON or CSV mapping report for recovery and audit.',
    param: { name: 'input', description: 'Report format (json or csv).', schema: exportMappingReportInputSchema, tsType: 'ExportMappingReportInput' },
    result: { schema: exportMappingReportResultSchema, tsType: 'ExportMappingReportResult' },
  },
  scanStagingFiles: {
    description: 'Scan the configured staging temp directory and plan recoverable manifests.',
    result: { schema: scanStagingResultSchema, tsType: 'ScanStagingResult' },
  },
  listIngestionManifests: {
    description: 'List staged/reviewed/moving/indexed/failed ingestion manifests.',
    result: { schema: ingestionManifestListSchema, tsType: 'IngestionManifest[]' },
  },
  listIngestionTasks: {
    description: 'List durable ingestion task progress records (running/succeeded/failed/interrupted).',
    result: { schema: ingestionTaskListSchema, tsType: 'IngestionTask[]' },
  },
  fetchIngestionMetadata: {
    description: 'Fetch candidate metadata and tags from FC2CMADB/FC2PPVDB for a staged manifest.',
    param: { name: 'input', description: 'Manifest id.', schema: fetchIngestionMetadataInputSchema, tsType: 'FetchIngestionMetadataInput' },
    result: { schema: fetchedMetadataCandidateSchema, tsType: 'FetchedMetadataCandidate' },
  },
  reviewIngestion: {
    description: 'Record human review approval/rejection and confirmed tags for a manifest.',
    param: { name: 'input', description: 'Review decision, metadata and tags.', schema: reviewIngestionInputSchema, tsType: 'ReviewIngestionInput' },
    result: { schema: reviewIngestionResultSchema, tsType: 'ReviewIngestionResult' },
  },
  commitIngestion: {
    description: 'Execute a reviewed ingestion manifest (move + verify + index + conservative cleanup).',
    param: { name: 'input', description: 'Manifest id.', schema: commitIngestionInputSchema, tsType: 'CommitIngestionInput' },
    result: { schema: commitIngestionResultSchema, tsType: 'CommitIngestionResult' },
  },
  reconcileIngestion: {
    description: 'Reconcile interrupted manifests (copied-not-deleted, moved-not-indexed, indexed-but-missing).',
    result: { schema: reconcileIngestionResultSchema, tsType: 'ReconcileIngestionResult' },
  },
  openStagingFile: {
    description: 'Open a video file currently inside the Host-configured staging temp folder using the native player.',
    param: { name: 'input', description: 'Relative path inside stagingDir.', schema: openStagingFileInputSchema, tsType: 'OpenStagingFileInput' },
    result: { schema: mediaActionResultSchema, tsType: 'MediaActionResult' },
  },
  deleteStagingFile: {
    description: 'Safely soft-delete an unindexed video file inside the staging temp folder into <stagingDir>/.trash.',
    param: { name: 'input', description: 'Manifest id and/or staging relativePath with expectedFileSize confirmation.', schema: deleteStagingFileInputSchema, tsType: 'DeleteStagingFileInput' },
    result: { schema: deleteStagingFileResultSchema, tsType: 'DeleteStagingFileResult' },
  },
  previewManifestPerformers: {
    description: 'Preview deterministic performer-alias matches, pending review items, and normal tag matches for a manifest.',
    param: { name: 'input', description: 'Manifest id.', schema: previewManifestPerformersInputSchema, tsType: 'PreviewManifestPerformersInput' },
    result: { schema: manifestPerformerPreviewSchema, tsType: 'ManifestPerformerPreview' },
  },
  previewTagNames: {
    description: 'Pure read-only preview resolving arbitrary draft tag names against active tags and aliases.',
    param: { name: 'input', description: 'Draft tag names to resolve against active tags and aliases.', schema: previewTagNamesInputSchema, tsType: 'PreviewTagNamesInput' },
    result: { schema: normalTagPreviewListSchema, tsType: 'NormalTagPreviewEntry[]' },
  },
  listPerformerAliases: {
    description: 'List explicit performer-alias mappings with remediation and ambiguity metadata.',
    result: { schema: performerAliasListSchema, tsType: 'PerformerAliasRecord[]' },
  },
  upsertPerformerAlias: {
    description: 'Create or update a durable performer-alias mapping (normalized source name -> tagId).',
    param: { name: 'input', description: 'Raw performer alias, target tagId, and policy.', schema: upsertPerformerAliasInputSchema, tsType: 'UpsertPerformerAliasInput' },
    result: { schema: upsertPerformerAliasResultSchema, tsType: 'UpsertPerformerAliasResult' },
  },
  deletePerformerAlias: {
    description: 'Remove a performer-alias mapping by id.',
    param: { name: 'input', description: 'Performer alias id.', schema: deletePerformerAliasInputSchema, tsType: 'DeletePerformerAliasInput' },
    result: { schema: deletePerformerAliasResultSchema, tsType: 'DeletePerformerAliasResult' },
  },
  listPerformerReviewQueue: {
    description: 'List pending or historical performer review queue items.',
    param: { name: 'input', description: 'Optional status/manifest filter.', optional: true, schema: listPerformerReviewInputSchema.optional(), tsType: 'ListPerformerReviewInput' },
    result: { schema: performerReviewListSchema, tsType: 'PerformerReviewItem[]' },
  },
  resolvePerformerReview: {
    description: 'Resolve a performer review queue item (bind existing tag, create performer tag, or skip).',
    param: { name: 'input', description: 'Review item id, resolution mode, and binding options.', schema: resolvePerformerReviewInputSchema, tsType: 'ResolvePerformerReviewInput' },
    result: { schema: resolvePerformerReviewResultSchema, tsType: 'ResolvePerformerReviewResult' },
  },
  promotePerformerTagToManual: {
    description: 'Promote an auto-applied performer-rule media tag association to manual protection.',
    param: { name: 'input', description: 'Media id and tag id.', schema: promotePerformerTagInputSchema, tsType: 'PromotePerformerTagInput' },
    result: { schema: promotePerformerTagResultSchema, tsType: 'PromotePerformerTagResult' },
  },
  fetchBackfillMetadata: {
    description: 'Pure read-only remote FC2 metadata lookup and preview assembly for an indexed media item.',
    param: { name: 'input', description: 'Media id and optional catalogCodeOverride.', schema: fetchBackfillMetadataInputSchema, tsType: 'FetchBackfillMetadataInput' },
    result: { schema: fetchBackfillMetadataResultSchema, tsType: 'FetchBackfillMetadataResult' },
  },
  applyMediaBackfill: {
    description: 'Atomically apply a human-confirmed Metadata Backfill draft (additive-only tags, performers, and base fields).',
    param: { name: 'input', description: 'Media id, expectedRevision, confirmed metadata, additive tags, and performer decisions.', schema: applyMediaBackfillInputSchema, tsType: 'ApplyMediaBackfillInput' },
    result: { schema: applyMediaBackfillResultSchema, tsType: 'ApplyMediaBackfillResult' },
  },
  listTagBlacklist: {
    description: 'List all scraped-tag blacklist entries stored in SQLite (with one-time legacy config import when writable).',
    result: { schema: tagBlacklistEntryListSchema, tsType: 'TagBlacklistEntry[]', symbol: 'TagBlacklistEntryList' },
  },
  addTagBlacklistEntries: {
    description: 'Add one or more scraped-tag blacklist entries to SQLite atomically.',
    param: { name: 'input', description: 'Raw tag names (comma/newline entries are parsed and deduplicated).', schema: addTagBlacklistInputSchema, tsType: 'AddTagBlacklistInput' },
    result: { schema: addTagBlacklistResultSchema, tsType: 'AddTagBlacklistResult' },
  },
  removeTagBlacklistEntry: {
    description: 'Remove a scraped-tag blacklist entry by id or raw tag name.',
    param: { name: 'input', description: 'Entry id or rawName to remove.', schema: removeTagBlacklistInputSchema, tsType: 'RemoveTagBlacklistInput' },
    result: { schema: removeTagBlacklistResultSchema, tsType: 'RemoveTagBlacklistResult' },
  },
  clearTagBlacklist: {
    description: 'Clear all scraped-tag blacklist entries from SQLite.',
    result: { schema: clearTagBlacklistResultSchema, tsType: 'ClearTagBlacklistResult' },
  },
  archiveAndBlacklistTag: {
    description: 'Atomically archive a tag, optionally detach it from linked media, and add its name to the scraped-tag blacklist.',
    param: { name: 'input', description: 'Tag id, expectedRevision, and optional detachFromMedia flag.', schema: archiveAndBlacklistTagInputSchema, tsType: 'ArchiveAndBlacklistTagInput' },
    result: { schema: archiveAndBlacklistTagResultSchema, tsType: 'ArchiveAndBlacklistTagResult' },
  },
} as const satisfies Record<string, RemoteMethodContract>;

export type MediaLibraryRemoteMethodName = keyof typeof MEDIA_LIBRARY_REMOTE_CONTRACT;

export interface MethodJsonSchemaProjection {
  readonly param?: Readonly<Record<string, unknown>>;
  readonly paramError?: string;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly resultError?: string;
}

export interface MethodSourceLocation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export function buildMediaLibraryRemoteSpec(
  jsonSchemas: Readonly<Partial<Record<MediaLibraryRemoteMethodName, MethodJsonSchemaProjection>>> = {},
  sourceLocations: Readonly<Partial<Record<MediaLibraryRemoteMethodName, MethodSourceLocation>>> = {},
): TypertRemoteSpec {
  const methods: Record<`${string}/${string}`, TypertRemoteMethodSpec> = {};

  for (const name of Object.keys(MEDIA_LIBRARY_REMOTE_CONTRACT) as MediaLibraryRemoteMethodName[]) {
    const def: RemoteMethodContract = MEDIA_LIBRARY_REMOTE_CONTRACT[name];
    const endpoint: `${string}/${string}` = `${MEDIA_LIBRARY_SERVICE}/${name}`;
    const projection = jsonSchemas[name];
    const sourceLocation = sourceLocations[name];

    const parameters: TypertRemoteParameterSpec[] = [];
    if (def.param) {
      const paramSchema = def.param.schema;
      const createParam = (): ZodType => paramSchema;
      const paramTypeSymbol =
        def.param.symbol ?? `${MEDIA_LIBRARY_PACKAGE}#${endpoint}:${def.param.name}`;
      const paramCodec: TypertRemoteCodecSpec = {
        mode: 'strict',
        typeSymbol: paramTypeSymbol,
        create: createParam,
        ...(projection?.param ? { jsonSchema: projection.param } : {}),
        ...(projection?.paramError ? { jsonSchemaError: projection.paramError } : {}),
      };
      parameters.push({
        name: def.param.name,
        ...(def.param.description ? { description: def.param.description } : {}),
        source: 'json',
        ...(def.param.optional ? { acceptsUndefined: true } : {}),
        codec: paramCodec,
        strictCodec: paramCodec,
      });
    }

    const resultSchema = def.result.schema;
    const resultSymbol = def.result.symbol ?? def.result.tsType;
    const resultCodec: TypertRemoteCodecSpec = {
      mode: 'strict',
      typeSymbol: `${MEDIA_LIBRARY_PACKAGE}/types#${resultSymbol}`,
      create: (): ZodType => resultSchema,
      ...(def.result.description ? { description: def.result.description } : {}),
      ...(projection?.result ? { jsonSchema: projection.result } : {}),
      ...(def.result.jsonSchemaError
        ? { jsonSchemaError: def.result.jsonSchemaError }
        : projection?.resultError
          ? { jsonSchemaError: projection.resultError }
          : {}),
    };

    methods[endpoint] = {
      service: MEDIA_LIBRARY_SERVICE,
      description: def.description,
      invocation: { kind: 'direct' },
      parameters,
      result: resultCodec,
      ...(sourceLocation ? { sourceLocation } : {}),
    };
  }

  return {
    package: MEDIA_LIBRARY_PACKAGE,
    methods,
  };
}

export type MediaLibraryRemoteServiceShape = {
  [K in MediaLibraryRemoteMethodName]: (typeof MEDIA_LIBRARY_REMOTE_CONTRACT)[K] extends {
    readonly param: { readonly optional: true; readonly schema: infer PS extends ZodType };
    readonly result: { readonly schema: infer RS extends ZodType };
  }
    ? (input?: z.input<PS>) => Promise<z.output<RS>>
    : (typeof MEDIA_LIBRARY_REMOTE_CONTRACT)[K] extends {
          readonly param: { readonly schema: infer PS extends ZodType };
          readonly result: { readonly schema: infer RS extends ZodType };
        }
      ? (input: z.input<PS>) => Promise<z.output<RS>>
      : (typeof MEDIA_LIBRARY_REMOTE_CONTRACT)[K] extends {
            readonly result: { readonly schema: infer RS extends ZodType };
          }
        ? () => Promise<z.output<RS>>
        : never;
};
