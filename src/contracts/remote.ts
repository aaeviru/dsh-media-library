import { z, type ZodType } from 'zod';
import type {
  TypertRemoteCodecSpec,
  TypertRemoteMethodSpec,
  TypertRemoteParameterSpec,
  TypertRemoteSpec,
} from '@deepseek-ai/dsh-typert-protocol';
import type * as Types from '../types.ts';

export const MEDIA_LIBRARY_PACKAGE = '@deepseek-ai/dsh-experimental-media-library';
export const MEDIA_LIBRARY_SERVICE = 'mediaLibrary';

// ---------------------------------------------------------------------------
// Shared primitives & enums
// ---------------------------------------------------------------------------

export const mediaIdSchema = z.string();

export const mediaRootConfigSchema = z
  .object({
    rootId: z.string(),
    label: z.string(),
    canonicalUncRoot: z.string(),
    enabled: z.boolean(),
  })
  .readonly();

export const m1TestMediaItemSchema = z
  .object({
    mediaId: z.string(),
    rootId: z.string(),
    relativePath: z.string(),
    label: z.string(),
    scenario: z.enum(['basic', 'spaces', 'cjk', 'comma', 'long_path', 'missing_file']),
  })
  .readonly();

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

export const mediaActionResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      mediaId: z.string(),
      action: z.enum(['open', 'reveal']),
      resolvedUncPath: z.string(),
      elapsedMs: z.number(),
    })
    .readonly(),
  z
    .object({
      ok: z.literal(false),
      mediaId: z.string(),
      action: z.enum(['open', 'reveal']),
      code: mediaActionErrorCodeSchema,
      message: z.string(),
      resolvedUncPath: z.string().optional(),
      elapsedMs: z.number(),
    })
    .readonly(),
]);

export const spikeStatusSchema = z
  .object({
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
  })
  .readonly();

export const libraryOverviewSchema = z
  .object({
    databasePath: z.string(),
    databaseExists: z.boolean(),
    schemaVersion: z.number(),
    activeUncRoot: z.string(),
    defaultTagStudioSourcePath: z.string(),
    counts: z
      .object({
        mediaFiles: z.number(),
        tags: z.number(),
        tagAliases: z.number(),
        mediaTags: z.number(),
        importRuns: z.number(),
      })
      .readonly(),
    lastImport: z
      .object({
        finishedAt: z.string(),
        status: z.string(),
        sourceFingerprint: z.string(),
        importedEntries: z.number(),
        skippedSidecarEntries: z.number(),
        importedTags: z.number(),
      })
      .readonly()
      .nullable(),
  })
  .readonly();

// ---------------------------------------------------------------------------
// Tags, search, media detail & TagStudio import
// ---------------------------------------------------------------------------

export const mediaFileStatusSchema = z.enum([
  'indexed',
  'missing',
  'offline',
  'unmapped',
  'permission_denied',
]);

export const ambiguousAliasWarningSchema = z
  .object({
    normalizedAlias: z.string(),
    matchingTags: z
      .array(
        z
          .object({
            id: z.number(),
            name: z.string(),
          })
          .readonly(),
      )
      .readonly(),
  })
  .readonly();

export const tagSummarySchema = z
  .object({
    id: z.number(),
    name: z.string(),
    normalizedName: z.string(),
    shorthand: z.string().nullable(),
    aliases: z.array(z.string()).readonly(),
    mediaCount: z.number(),
    revision: z.number(),
    archived: z.boolean(),
    mergedIntoId: z.number().nullable(),
  })
  .readonly();

export const listTagsInputSchema = z
  .object({
    query: z.string().optional(),
    limit: z.number().optional(),
    includeArchived: z.boolean().optional(),
  })
  .readonly();

export const listTagsResultSchema = z
  .object({
    tags: z.array(tagSummarySchema).readonly(),
    ambiguousAliases: z.array(ambiguousAliasWarningSchema).readonly(),
  })
  .readonly();

export const mediaTagChipSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    shorthand: z.string().nullable(),
  })
  .readonly();

export const mediaSearchItemSchema = z
  .object({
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
  })
  .readonly();

export const mediaDetailItemSchema = z
  .object({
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
    textFields: z
      .array(
        z
          .object({
            name: z.string(),
            value: z.string(),
            isMultiline: z.boolean(),
          })
          .readonly(),
      )
      .readonly(),
  })
  .readonly();

export const searchMediaInputSchema = z
  .object({
    text: z.string().optional(),
    catalogNumber: z.string().optional(),
    catalogMatchMode: z.enum(['exact', 'prefix']).optional(),
    tagIds: z.array(z.number()).readonly().optional(),
    tagNamesOrAliases: z.array(z.string()).readonly().optional(),
    untaggedOnly: z.boolean().optional(),
    dateFrom: z.string().optional(),
    dateTo: z.string().optional(),
    sortBy: z.enum(['media_date', 'added_at', 'catalog_number', 'filename']).optional(),
    sortOrder: z.enum(['desc', 'asc']).optional(),
    cursor: z.string().optional(),
    limit: z.number().optional(),
  })
  .readonly();

export const searchMediaResultSchema = z
  .object({
    items: z.array(mediaSearchItemSchema).readonly(),
    nextCursor: z.string().nullable(),
    totalMatching: z.number(),
    elapsedMs: z.number(),
    resolvedTagIds: z.array(z.number()).readonly(),
    unresolvedTagQueries: z.array(z.string()).readonly(),
    ambiguousAliases: z.array(ambiguousAliasWarningSchema).readonly(),
  })
  .readonly();

export const getMediaInputSchema = z
  .object({
    mediaId: z.string(),
  })
  .readonly();

export const getMediaResultSchema = mediaDetailItemSchema.nullable();

export const importTagStudioInputSchema = z
  .object({
    sourceDbPath: z.string().optional(),
    uncRoot: z.string().optional(),
    force: z.boolean().optional(),
  })
  .readonly();

export const importTagStudioResultSchema = z
  .object({
    ok: z.boolean(),
    status: z.enum(['succeeded', 'already_imported', 'failed']),
    message: z.string(),
    importedEntries: z.number(),
    skippedSidecarEntries: z.number(),
    importedTags: z.number(),
    importedMediaTags: z.number(),
    sourceSha256: z.string(),
  })
  .readonly();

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
  'TAG_ARCHIVED',
  'TAG_NOT_ARCHIVED',
  'READ_ONLY_DEGRADED',
  'INTERNAL_ERROR',
]);

export const mutationErrorSchema = z
  .object({
    ok: z.literal(false),
    code: mutationErrorCodeSchema,
    message: z.string(),
    failures: z
      .array(
        z
          .object({
            mediaId: z.string().nullable(),
            tagId: z.number().nullable(),
            code: mutationErrorCodeSchema,
            message: z.string(),
          })
          .readonly(),
      )
      .readonly(),
  })
  .readonly();

export const createTagInputSchema = z.object({ name: z.string() }).readonly();

export const renameTagInputSchema = z
  .object({
    tagId: z.number(),
    name: z.string(),
    expectedRevision: z.number(),
  })
  .readonly();

export const aliasInputSchema = z
  .object({
    tagId: z.number(),
    alias: z.string(),
    expectedRevision: z.number(),
  })
  .readonly();

export const tagRevisionInputSchema = z
  .object({
    tagId: z.number(),
    expectedRevision: z.number(),
  })
  .readonly();

export const setMediaTagsInputSchema = z
  .object({
    mediaIds: z.array(z.string()).readonly(),
    addTagIds: z.array(z.number()).readonly().optional(),
    removeTagIds: z.array(z.number()).readonly().optional(),
    expectedMediaRevisions: z
      .array(
        z
          .object({
            mediaId: z.string(),
            revision: z.number(),
          })
          .readonly(),
      )
      .readonly()
      .optional(),
  })
  .readonly();

export const previewMergeInputSchema = z
  .object({
    targetTagId: z.number(),
    sourceTagId: z.number(),
  })
  .readonly();

export const mergeTagsInputSchema = z
  .object({
    targetTagId: z.number(),
    sourceTagId: z.number(),
    expectedTargetRevision: z.number(),
    expectedSourceRevision: z.number(),
  })
  .readonly();

export const tagMutationResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      tagId: z.number(),
      revision: z.number(),
      mutationId: z.number(),
    })
    .readonly(),
  mutationErrorSchema,
]);

export const setMediaTagsResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      mutationId: z.number(),
      mediaCount: z.number(),
      added: z.number(),
      removed: z.number(),
      unchanged: z.number(),
    })
    .readonly(),
  mutationErrorSchema,
]);

export const mergePreviewResultSchema = z.union([
  z
    .object({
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
    })
    .readonly(),
  mutationErrorSchema,
]);

export const mergeTagsResultSchema = z.union([
  z
    .object({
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
    })
    .readonly(),
  mutationErrorSchema,
]);

// ---------------------------------------------------------------------------
// Backup, degraded mode & mapping report export
// ---------------------------------------------------------------------------

export const opsStatusSchema = z
  .object({
    localDataDir: z.string(),
    localDatabasePath: z.string(),
    backupDir: z.string(),
    nasBackupDir: z.string().nullable(),
    dailyRetentionCount: z.number(),
    preMigrateRetentionCount: z.number(),
    autoDailyBackup: z.boolean(),
    lastAutoBackupAt: z.string().nullable(),
    lastBackupSha256: z.string().nullable(),
    degradedState: z
      .object({
        degraded: z.boolean(),
        reason: z.string().nullable(),
        schemaVersion: z.number(),
        supportedMaxVersion: z.number(),
        healthOk: z.boolean(),
        checkedAt: z.string(),
      })
      .readonly(),
    backups: z
      .array(
        z
          .object({
            filename: z.string(),
            path: z.string(),
            kind: z.enum(['daily', 'pre-migrate']),
            size: z.number(),
            mtimeIso: z.string(),
          })
          .readonly(),
      )
      .readonly(),
  })
  .readonly();

export const createBackupInputSchema = z
  .object({
    reason: z.enum(['manual', 'daily']).optional(),
  })
  .readonly();

export const createBackupResultSchema = z
  .object({
    ok: z.boolean(),
    backupPath: z.string().optional(),
    sha256: z.string().optional(),
    size: z.number().optional(),
    prunedCount: z.number().optional(),
    nasCopyPath: z.string().nullable().optional(),
    nasCopyWarning: z.string().nullable().optional(),
    error: z.string().optional(),
  })
  .readonly();

export const mappingReportFormatSchema = z.enum(['json', 'csv']);

export const exportMappingReportInputSchema = z
  .object({
    format: mappingReportFormatSchema,
  })
  .readonly();

export const exportMappingReportResultSchema = z
  .object({
    ok: z.boolean(),
    format: mappingReportFormatSchema,
    filename: z.string(),
    mimeType: z.string(),
    rowCount: z.number(),
    sha256: z.string(),
    content: z.string(),
    error: z.string().optional(),
  })
  .readonly();

// ---------------------------------------------------------------------------
// Ingestion & staging file operations
// ---------------------------------------------------------------------------

export const ingestionStateSchema = z.enum(['planned', 'reviewed', 'moving', 'indexed', 'failed']);
export const ingestionReviewDecisionSchema = z.enum(['pending', 'approved', 'rejected']);

export const ingestionTagSchema = z
  .object({
    tagId: z.number().optional(),
    name: z.string(),
  })
  .readonly();

export const ingestionManifestSchema = z
  .object({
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
  })
  .readonly();

export const ingestionManifestListSchema = z.array(ingestionManifestSchema);

export const ingestionTaskSchema = z
  .object({
    id: z.number(),
    targetKey: z.string(),
    op: z.enum(['fetch', 'commit', 'reconcile']),
    status: z.enum(['running', 'succeeded', 'failed', 'interrupted']),
    phase: z.enum(['validation', 'rename', 'copy', 'hash', 'quick_check', 'index', 'cleanup']),
    phaseStartedAt: z.string(),
    waitingWarning: z.boolean(),
    message: z.string(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
  })
  .readonly();

export const ingestionTaskListSchema = z.array(ingestionTaskSchema);

export const scanStagingResultSchema = z
  .object({
    ok: z.boolean(),
    stagingDir: z.string(),
    targetRootId: z.string(),
    targetSubdir: z.string(),
    autoDateSubdir: z.boolean().optional(),
    elapsedMs: z.number(),
    files: z
      .array(
        z
          .object({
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
          })
          .readonly(),
      )
      .readonly(),
    manifests: z.array(ingestionManifestSchema).readonly(),
    error: z.string().optional(),
  })
  .readonly();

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

export const fetchIngestionMetadataInputSchema = z
  .object({
    manifestId: z.number().optional(),
    relativePath: z.string().optional(),
  })
  .readonly();

export const fetchedMetadataCandidateSchema = z
  .object({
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
  })
  .readonly();

export const reviewIngestionInputSchema = z
  .object({
    manifestId: z.number().optional(),
    relativePath: z.string().optional(),
    decision: z.enum(['approved', 'rejected']),
    title: z.string().optional(),
    catalogNumber: z.string().optional(),
    mediaDate: z.string().optional(),
    tagIds: z.array(z.number()).readonly().optional(),
    newTagNames: z.array(z.string()).readonly().optional(),
  })
  .readonly();

export const reviewIngestionResultSchema = z
  .object({
    ok: z.boolean(),
    code: z.union([mutationErrorCodeSchema, z.literal('MANIFEST_NOT_FOUND')]).optional(),
    message: z.string().optional(),
    manifest: ingestionManifestSchema.nullable().optional(),
  })
  .readonly();

export const commitIngestionInputSchema = z
  .object({
    manifestId: z.number(),
  })
  .readonly();

export const commitIngestionResultSchema = z
  .object({
    ok: z.boolean(),
    activeTask: ingestionTaskSchema.optional(),
    code: z
      .union([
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
      ])
      .optional(),
    message: z.string(),
    idempotentReplay: z.boolean().optional(),
    mediaId: z.number().nullable().optional(),
    warning: z.string().nullable().optional(),
    manifest: ingestionManifestSchema.nullable().optional(),
  })
  .readonly();

export const reconcileIngestionResultSchema = z
  .object({
    ok: z.boolean(),
    activeTask: ingestionTaskSchema.optional(),
    reconciledCount: z.number(),
    copiedNotDeletedFixed: z.number(),
    movedNotIndexedFixed: z.number(),
    indexedButMissingMarked: z.number(),
    errors: z.array(z.string()).readonly(),
    manifests: z.array(ingestionManifestSchema).readonly(),
  })
  .readonly();

export const openStagingFileInputSchema = z
  .object({
    relativePath: z.string(),
  })
  .readonly();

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

export const deleteStagingFileInputSchema = z
  .object({
    manifestId: z.number().optional(),
    relativePath: z.string().optional(),
    expectedFileSize: z.number(),
  })
  .readonly();

export const deleteStagingFileResultSchema = z
  .object({
    ok: z.boolean(),
    code: deleteStagingFileErrorCodeSchema.optional(),
    message: z.string(),
    deletedManifestId: z.number().nullable().optional(),
    trashRelativePath: z.string().optional(),
    fileSize: z.number().optional(),
  })
  .readonly();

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

export const moveMediaInputSchema = z
  .strictObject({
    mediaId: z.string(),
    targetSubdir: z.string(),
    expectedRevision: z.number(),
  })
  .readonly();

export const moveMediaResultSchema = z
  .object({
    ok: z.boolean(),
    code: moveMediaErrorCodeSchema.optional(),
    message: z.string(),
    mediaId: z.string().optional(),
    rootId: z.string().optional(),
    previousRelativePath: z.string().optional(),
    relativePath: z.string().optional(),
    revision: z.number().optional(),
    mutationId: z.number().optional(),
  })
  .readonly();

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
  'IN_PROGRESS',
  'READ_ONLY_DEGRADED',
  'TRASH_MOVE_FAILED',
]);

export const deleteMediaInputSchema = z
  .strictObject({
    mediaId: z.string(),
    expectedRevision: z.number(),
  })
  .readonly();

export const deleteMediaResultSchema = z
  .object({
    ok: z.boolean(),
    code: deleteMediaErrorCodeSchema.optional(),
    message: z.string(),
    mediaId: z.string().optional(),
    deletedTagCount: z.number().optional(),
    trashRelativePath: z.string().optional(),
    fileSize: z.number().optional(),
    mutationId: z.number().optional(),
  })
  .readonly();

// ---------------------------------------------------------------------------
// Performer alias & review queue
// ---------------------------------------------------------------------------

export const performerAliasPolicySchema = z.enum(['auto', 'always_ask']);
export const performerReviewReasonSchema = z.enum(['unknown', 'ambiguous', 'archived_target']);
export const performerReviewStatusSchema = z.enum(['pending', 'resolved', 'skipped']);
export const performerResolutionModeSchema = z.enum(['bind_existing', 'create_performer_tag', 'skip']);

export const performerAliasRecordSchema = z
  .object({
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
  })
  .readonly();

export const performerAliasListSchema = z.array(performerAliasRecordSchema);

export const performerCandidateTagSchema = z
  .object({
    id: z.number(),
    name: z.string(),
    kind: z.string(),
  })
  .readonly();

export const performerReviewItemSchema = z
  .object({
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
  })
  .readonly();

export const performerReviewListSchema = z.array(performerReviewItemSchema);

export const performerPreviewEntrySchema = z
  .object({
    reviewId: z.number().nullable(),
    rawName: z.string(),
    normalizedName: z.string(),
    tagId: z.number(),
    tagName: z.string(),
    source: z.enum(['performer-rule', 'manual']),
    confidence: z.number().nullable(),
    resolutionMode: performerResolutionModeSchema.nullable(),
    alreadyManual: z.boolean(),
  })
  .readonly();

export const performerSkippedEntrySchema = z
  .object({
    reviewId: z.number(),
    rawName: z.string(),
    normalizedName: z.string(),
  })
  .readonly();

export const normalTagPreviewEntrySchema = z
  .object({
    rawName: z.string(),
    matchedTagId: z.number().nullable(),
    matchedTagName: z.string().nullable(),
    matchedVia: z.enum(['name', 'alias', 'new']),
  })
  .readonly();

export const normalTagPreviewListSchema = z.array(normalTagPreviewEntrySchema);

export const previewTagNamesInputSchema = z
  .object({
    names: z.array(z.string()).readonly(),
  })
  .readonly();

export const previewManifestPerformersInputSchema = z
  .object({
    manifestId: z.number(),
  })
  .readonly();

export const manifestPerformerPreviewSchema = z
  .object({
    manifestId: z.number(),
    canCommit: z.boolean(),
    autoMatched: z.array(performerPreviewEntrySchema).readonly(),
    humanResolved: z.array(performerPreviewEntrySchema).readonly(),
    skipped: z.array(z.string()).readonly(),
    skippedEntries: z.array(performerSkippedEntrySchema).readonly(),
    pendingReview: z.array(performerReviewItemSchema).readonly(),
    normalTags: z.array(normalTagPreviewEntrySchema).readonly(),
  })
  .readonly();

export const upsertPerformerAliasInputSchema = z
  .object({
    rawAlias: z.string(),
    tagId: z.number(),
    policy: performerAliasPolicySchema.optional(),
    note: z.string().optional(),
  })
  .readonly();

export const upsertPerformerAliasResultSchema = z
  .object({
    ok: z.boolean(),
    code: mutationErrorCodeSchema.optional(),
    message: z.string().optional(),
    alias: performerAliasRecordSchema.nullable().optional(),
  })
  .readonly();

export const deletePerformerAliasInputSchema = z
  .object({
    aliasId: z.number(),
  })
  .readonly();

export const deletePerformerAliasResultSchema = z
  .object({
    ok: z.boolean(),
    code: mutationErrorCodeSchema.optional(),
    message: z.string().optional(),
  })
  .readonly();

export const listPerformerReviewInputSchema = z
  .object({
    status: z.enum(['pending', 'resolved', 'skipped', 'all']).optional(),
    manifestId: z.number().optional(),
  })
  .readonly();

export const resolvePerformerReviewInputSchema = z
  .object({
    reviewId: z.number().optional(),
    manifestId: z.number().optional(),
    rawName: z.string().optional(),
    mode: performerResolutionModeSchema,
    tagId: z.number().optional(),
    newTagName: z.string().optional(),
    rememberRule: z.boolean().optional(),
    rulePolicy: performerAliasPolicySchema.optional(),
  })
  .readonly();

export const resolvePerformerReviewResultSchema = z
  .object({
    ok: z.boolean(),
    code: z.union([mutationErrorCodeSchema, z.literal('REVIEW_NOT_FOUND')]).optional(),
    message: z.string().optional(),
    item: performerReviewItemSchema.nullable().optional(),
    createdTagId: z.number().nullable().optional(),
  })
  .readonly();

export const promotePerformerTagInputSchema = z
  .object({
    mediaId: z.string(),
    tagId: z.number(),
  })
  .readonly();

export const promotePerformerTagResultSchema = z
  .object({
    ok: z.boolean(),
    code: mutationErrorCodeSchema.optional(),
    message: z.string().optional(),
    promoted: z.boolean().optional(),
  })
  .readonly();

// ---------------------------------------------------------------------------
// Metadata backfill (strict inputs)
// ---------------------------------------------------------------------------

export const fetchBackfillMetadataInputSchema = z
  .strictObject({
    mediaId: z.string(),
    catalogCodeOverride: z.string().optional(),
  })
  .readonly();

export const fetchBackfillMetadataResultSchema = z
  .object({
    ok: z.boolean(),
    code: z
      .enum(['INVALID_INPUT', 'MEDIA_NOT_FOUND', 'PATH_TRAVERSAL_REJECTED', 'REVISION_CONFLICT'])
      .optional(),
    category: metadataLookupCategorySchema,
    reason: z.string(),
    provider: z.string().nullable(),
    sourceUrl: z.string(),
    resolvedCode: z.string().nullable(),
    media: getMediaResultSchema,
    remote: z
      .object({
        title: z.string().nullable(),
        writer: z.string().nullable(),
        mediaDate: z.string().nullable(),
        actresses: z.array(z.string()).readonly(),
        candidateTags: z.array(z.string()).readonly(),
      })
      .readonly()
      .nullable(),
    suggested: z
      .object({
        title: z.string().nullable(),
        catalogNumber: z.string().nullable(),
        mediaDate: z.string().nullable(),
      })
      .readonly()
      .nullable(),
    candidateTagPreviews: z.array(normalTagPreviewEntrySchema).readonly(),
    performers: z
      .object({
        autoMatched: z
          .array(
            z
              .object({
                rawName: z.string(),
                normalizedName: z.string(),
                tagId: z.number(),
                tagName: z.string(),
                alreadyAssigned: z.boolean(),
                alreadyManual: z.boolean(),
              })
              .readonly(),
          )
          .readonly(),
        pending: z
          .array(
            z
              .object({
                rawName: z.string(),
                normalizedName: z.string(),
                reason: performerReviewReasonSchema,
                candidateTags: z.array(performerCandidateTagSchema).readonly(),
              })
              .readonly(),
          )
          .readonly(),
      })
      .readonly(),
  })
  .readonly();

export const backfillPerformerDecisionSchema = z.union([
  z
    .strictObject({
      rawName: z.string(),
      mode: z.literal('auto'),
      tagId: z.number(),
    })
    .readonly(),
  z
    .strictObject({
      rawName: z.string(),
      mode: z.literal('bind_existing'),
      tagId: z.number(),
      rememberRule: z.boolean().optional(),
      rulePolicy: performerAliasPolicySchema.optional(),
    })
    .readonly(),
  z
    .strictObject({
      rawName: z.string(),
      mode: z.literal('create_performer_tag'),
      newTagName: z.string().optional(),
      rememberRule: z.boolean().optional(),
      rulePolicy: performerAliasPolicySchema.optional(),
    })
    .readonly(),
  z
    .strictObject({
      rawName: z.string(),
      mode: z.literal('skip'),
    })
    .readonly(),
]);

export const applyMediaBackfillInputSchema = z
  .strictObject({
    mediaId: z.string(),
    expectedRevision: z.number(),
    provider: z.string().nullable().optional(),
    sourceUrl: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    mediaDate: z.string().nullable().optional(),
    catalogNumber: z.string().nullable().optional(),
    addTagIds: z.array(z.number()).readonly().optional(),
    addTagNames: z.array(z.string()).readonly().optional(),
    performerDecisions: z.array(backfillPerformerDecisionSchema).readonly().optional(),
  })
  .readonly();

export const applyMediaBackfillResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      mutationId: z.number(),
      mediaId: z.string(),
      revision: z.number(),
      addedTagCount: z.number(),
      createdTagIds: z.array(z.number()).readonly(),
      rememberedAliases: z.number(),
      media: mediaDetailItemSchema,
    })
    .readonly(),
  mutationErrorSchema,
]);

// ---------------------------------------------------------------------------
// Single-source Remote RPC contract registry (all 41 @Remote methods)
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
    param: {
      name: 'input',
      description: 'Tag filter parameters.',
      optional: true,
      schema: listTagsInputSchema.optional(),
      tsType: 'ListTagsInput',
    },
    result: { schema: listTagsResultSchema, tsType: 'ListTagsResult' },
  },
  searchMedia: {
    description:
      'Search imported media by text, catalog number, date range, and multi-tag AND filters with stable keyset pagination.',
    param: {
      name: 'input',
      description: 'Search filter and cursor parameters.',
      optional: true,
      schema: searchMediaInputSchema.optional(),
      tsType: 'SearchMediaInput',
    },
    result: { schema: searchMediaResultSchema, tsType: 'SearchMediaResult' },
  },
  getMedia: {
    description: 'Get full details for a single media item by its mediaId.',
    param: {
      name: 'input',
      description: 'Media lookup input.',
      schema: getMediaInputSchema,
      tsType: 'GetMediaInput',
    },
    result: {
      schema: getMediaResultSchema,
      tsType: 'MediaDetailItem | null',
      symbol: 'MediaDetailItem',
    },
  },
  importTagStudioCopy: {
    description: 'Import a read-only TagStudio ts_library.sqlite copy into the local SQLite database.',
    param: {
      name: 'input',
      description: 'Optional import parameters.',
      optional: true,
      schema: importTagStudioInputSchema.optional(),
      tsType: 'ImportTagStudioInput',
    },
    result: { schema: importTagStudioResultSchema, tsType: 'ImportTagStudioResult' },
  },
  openMedia: {
    description: 'Open a media item by its allowlisted mediaId in the default Windows media player.',
    param: {
      name: 'mediaId',
      description: 'Registered media item identifier.',
      schema: mediaIdSchema,
      tsType: 'string',
    },
    result: { schema: mediaActionResultSchema, tsType: 'MediaActionResult' },
  },
  revealMedia: {
    description: 'Reveal and highlight a media item by its allowlisted mediaId in Windows Explorer.',
    param: {
      name: 'mediaId',
      description: 'Registered media item identifier.',
      schema: mediaIdSchema,
      tsType: 'string',
    },
    result: { schema: mediaActionResultSchema, tsType: 'MediaActionResult' },
  },
  moveMedia: {
    description: 'Move a single indexed video file to a non-empty subdirectory under its allowlisted media root.',
    param: {
      name: 'input',
      description: 'Media id, target subdirectory under root, and expected revision.',
      schema: moveMediaInputSchema,
      tsType: 'MoveMediaInput',
    },
    result: { schema: moveMediaResultSchema, tsType: 'MoveMediaResult' },
  },
  deleteMedia: {
    description:
      'Soft-delete a single indexed video file into <root>/.trash and remove its catalog record and bound tags.',
    param: {
      name: 'input',
      description: 'Media id and expected revision.',
      schema: deleteMediaInputSchema,
      tsType: 'DeleteMediaInput',
    },
    result: { schema: deleteMediaResultSchema, tsType: 'DeleteMediaResult' },
  },
  createTag: {
    description: 'Create a custom tag (name is trimmed; normalized-name collisions return TAG_NAME_CONFLICT).',
    param: {
      name: 'input',
      description: 'New tag name.',
      schema: createTagInputSchema,
      tsType: 'CreateTagInput',
    },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  renameTag: {
    description: 'Rename a tag using optimistic revision checking.',
    param: {
      name: 'input',
      description: 'Tag id, new name and expected revision.',
      schema: renameTagInputSchema,
      tsType: 'RenameTagInput',
    },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  addAlias: {
    description: "Add an alias to a tag; clashes with other tags' names or aliases return ALIAS_CONFLICT.",
    param: {
      name: 'input',
      description: 'Tag id, alias text and expected revision.',
      schema: aliasInputSchema,
      tsType: 'AliasInput',
    },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  removeAlias: {
    description: 'Remove an alias from a tag using optimistic revision checking.',
    param: {
      name: 'input',
      description: 'Tag id, alias text and expected revision.',
      schema: aliasInputSchema,
      tsType: 'AliasInput',
    },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  setMediaTags: {
    description: 'Atomically add and/or remove tags on up to 200 media items by mediaId and tagId.',
    param: {
      name: 'input',
      description: 'Media ids, tag ids to add and remove.',
      schema: setMediaTagsInputSchema,
      tsType: 'SetMediaTagsInput',
    },
    result: { schema: setMediaTagsResultSchema, tsType: 'SetMediaTagsResult' },
  },
  previewMerge: {
    description: 'Read-only impact preview of merging tag B (source) into tag A (target).',
    param: {
      name: 'input',
      description: 'Target (A) and source (B) tag ids.',
      schema: previewMergeInputSchema,
      tsType: 'PreviewMergeInput',
    },
    result: { schema: mergePreviewResultSchema, tsType: 'MergePreviewResult' },
  },
  mergeTags: {
    description: 'Merge tag B (source) into tag A (target) atomically; B is archived, never deleted.',
    param: {
      name: 'input',
      description: 'Target and source tag ids with the previewed revisions.',
      schema: mergeTagsInputSchema,
      tsType: 'MergeTagsInput',
    },
    result: { schema: mergeTagsResultSchema, tsType: 'MergeTagsResult' },
  },
  archiveTag: {
    description: 'Archive a tag non-destructively (existing associations and search stay readable).',
    param: {
      name: 'input',
      description: 'Tag id and expected revision.',
      schema: tagRevisionInputSchema,
      tsType: 'TagRevisionInput',
    },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  restoreTag: {
    description: 'Restore an archived tag.',
    param: {
      name: 'input',
      description: 'Tag id and expected revision.',
      schema: tagRevisionInputSchema,
      tsType: 'TagRevisionInput',
    },
    result: { schema: tagMutationResultSchema, tsType: 'TagMutationResult' },
  },
  getOpsStatus: {
    description: 'Read backup retention, degraded-mode status, and managed backup inventory.',
    result: { schema: opsStatusSchema, tsType: 'OpsStatus' },
  },
  createBackup: {
    description: 'Create a verified online SQLite backup and prune excess old plugin backups.',
    param: {
      name: 'input',
      description: 'Optional backup reason.',
      optional: true,
      schema: createBackupInputSchema.optional(),
      tsType: 'CreateBackupInput',
    },
    result: { schema: createBackupResultSchema, tsType: 'CreateBackupResult' },
  },
  exportMappingReport: {
    description: 'Export a portable JSON or CSV mapping report for recovery and audit.',
    param: {
      name: 'input',
      description: 'Report format (json or csv).',
      schema: exportMappingReportInputSchema,
      tsType: 'ExportMappingReportInput',
    },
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
    param: {
      name: 'input',
      description: 'Manifest id.',
      schema: fetchIngestionMetadataInputSchema,
      tsType: 'FetchIngestionMetadataInput',
    },
    result: { schema: fetchedMetadataCandidateSchema, tsType: 'FetchedMetadataCandidate' },
  },
  reviewIngestion: {
    description: 'Record human review approval/rejection and confirmed tags for a manifest.',
    param: {
      name: 'input',
      description: 'Review decision, metadata and tags.',
      schema: reviewIngestionInputSchema,
      tsType: 'ReviewIngestionInput',
    },
    result: { schema: reviewIngestionResultSchema, tsType: 'ReviewIngestionResult' },
  },
  commitIngestion: {
    description: 'Execute a reviewed ingestion manifest (move + verify + index + conservative cleanup).',
    param: {
      name: 'input',
      description: 'Manifest id.',
      schema: commitIngestionInputSchema,
      tsType: 'CommitIngestionInput',
    },
    result: { schema: commitIngestionResultSchema, tsType: 'CommitIngestionResult' },
  },
  reconcileIngestion: {
    description: 'Reconcile interrupted manifests (copied-not-deleted, moved-not-indexed, indexed-but-missing).',
    result: { schema: reconcileIngestionResultSchema, tsType: 'ReconcileIngestionResult' },
  },
  openStagingFile: {
    description: 'Open a video file currently inside the Host-configured staging temp folder using the native player.',
    param: {
      name: 'input',
      description: 'Relative path inside stagingDir.',
      schema: openStagingFileInputSchema,
      tsType: 'OpenStagingFileInput',
    },
    result: { schema: mediaActionResultSchema, tsType: 'MediaActionResult' },
  },
  deleteStagingFile: {
    description:
      'Safely soft-delete an unindexed video file inside the staging temp folder into <stagingDir>/.trash.',
    param: {
      name: 'input',
      description: 'Manifest id and/or staging relativePath with expectedFileSize confirmation.',
      schema: deleteStagingFileInputSchema,
      tsType: 'DeleteStagingFileInput',
    },
    result: { schema: deleteStagingFileResultSchema, tsType: 'DeleteStagingFileResult' },
  },
  previewManifestPerformers: {
    description:
      'Preview deterministic performer-alias matches, pending review items, and normal tag matches for a manifest.',
    param: {
      name: 'input',
      description: 'Manifest id.',
      schema: previewManifestPerformersInputSchema,
      tsType: 'PreviewManifestPerformersInput',
    },
    result: { schema: manifestPerformerPreviewSchema, tsType: 'ManifestPerformerPreview' },
  },
  previewTagNames: {
    description: 'Pure read-only preview resolving arbitrary draft tag names against active tags and aliases.',
    param: {
      name: 'input',
      description: 'Draft tag names to resolve against active tags and aliases.',
      schema: previewTagNamesInputSchema,
      tsType: 'PreviewTagNamesInput',
    },
    result: { schema: normalTagPreviewListSchema, tsType: 'NormalTagPreviewEntry[]' },
  },
  listPerformerAliases: {
    description: 'List explicit performer-alias mappings with remediation and ambiguity metadata.',
    result: { schema: performerAliasListSchema, tsType: 'PerformerAliasRecord[]' },
  },
  upsertPerformerAlias: {
    description: 'Create or update a durable performer-alias mapping (normalized source name -> tagId).',
    param: {
      name: 'input',
      description: 'Raw performer alias, target tagId, and policy.',
      schema: upsertPerformerAliasInputSchema,
      tsType: 'UpsertPerformerAliasInput',
    },
    result: { schema: upsertPerformerAliasResultSchema, tsType: 'UpsertPerformerAliasResult' },
  },
  deletePerformerAlias: {
    description: 'Remove a performer-alias mapping by id.',
    param: {
      name: 'input',
      description: 'Performer alias id.',
      schema: deletePerformerAliasInputSchema,
      tsType: 'DeletePerformerAliasInput',
    },
    result: { schema: deletePerformerAliasResultSchema, tsType: 'DeletePerformerAliasResult' },
  },
  listPerformerReviewQueue: {
    description: 'List pending or historical performer review queue items.',
    param: {
      name: 'input',
      description: 'Optional status/manifest filter.',
      optional: true,
      schema: listPerformerReviewInputSchema.optional(),
      tsType: 'ListPerformerReviewInput',
    },
    result: { schema: performerReviewListSchema, tsType: 'PerformerReviewItem[]' },
  },
  resolvePerformerReview: {
    description: 'Resolve a performer review queue item (bind existing tag, create performer tag, or skip).',
    param: {
      name: 'input',
      description: 'Review item id, resolution mode, and binding options.',
      schema: resolvePerformerReviewInputSchema,
      tsType: 'ResolvePerformerReviewInput',
    },
    result: { schema: resolvePerformerReviewResultSchema, tsType: 'ResolvePerformerReviewResult' },
  },
  promotePerformerTagToManual: {
    description: 'Promote an auto-applied performer-rule media tag association to manual protection.',
    param: {
      name: 'input',
      description: 'Media id and tag id.',
      schema: promotePerformerTagInputSchema,
      tsType: 'PromotePerformerTagInput',
    },
    result: { schema: promotePerformerTagResultSchema, tsType: 'PromotePerformerTagResult' },
  },
  fetchBackfillMetadata: {
    description: 'Pure read-only remote FC2 metadata lookup and preview assembly for an indexed media item.',
    param: {
      name: 'input',
      description: 'Media id and optional catalogCodeOverride.',
      schema: fetchBackfillMetadataInputSchema,
      tsType: 'FetchBackfillMetadataInput',
    },
    result: { schema: fetchBackfillMetadataResultSchema, tsType: 'FetchBackfillMetadataResult' },
  },
  applyMediaBackfill: {
    description:
      'Atomically apply a human-confirmed Metadata Backfill draft (additive-only tags, performers, and base fields).',
    param: {
      name: 'input',
      description: 'Media id, expectedRevision, confirmed metadata, additive tags, and performer decisions.',
      schema: applyMediaBackfillInputSchema,
      tsType: 'ApplyMediaBackfillInput',
    },
    result: { schema: applyMediaBackfillResultSchema, tsType: 'ApplyMediaBackfillResult' },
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

// ---------------------------------------------------------------------------
// Compile-time bidirectional contract alignment checks against `src/types.ts`
// ---------------------------------------------------------------------------

type AssertContractMatch<Schema extends ZodType, Expected> = [z.output<Schema>] extends [Expected]
  ? [Expected] extends [z.input<Schema>]
    ? true
    : never
  : never;

type _VerifyContractTypes = readonly [
  AssertContractMatch<typeof spikeStatusSchema, Types.SpikeStatus>,
  AssertContractMatch<typeof libraryOverviewSchema, Types.LibraryOverview>,
  AssertContractMatch<typeof listTagsInputSchema, Types.ListTagsInput>,
  AssertContractMatch<typeof listTagsResultSchema, Types.ListTagsResult>,
  AssertContractMatch<typeof searchMediaInputSchema, Types.SearchMediaInput>,
  AssertContractMatch<typeof searchMediaResultSchema, Types.SearchMediaResult>,
  AssertContractMatch<typeof getMediaInputSchema, Types.GetMediaInput>,
  AssertContractMatch<typeof getMediaResultSchema, Types.MediaDetailItem | null>,
  AssertContractMatch<typeof importTagStudioInputSchema, Types.ImportTagStudioInput>,
  AssertContractMatch<typeof importTagStudioResultSchema, Types.ImportTagStudioResult>,
  AssertContractMatch<typeof mediaActionResultSchema, Types.MediaActionResult>,
  AssertContractMatch<typeof moveMediaInputSchema, Types.MoveMediaInput>,
  AssertContractMatch<typeof moveMediaResultSchema, Types.MoveMediaResult>,
  AssertContractMatch<typeof deleteMediaInputSchema, Types.DeleteMediaInput>,
  AssertContractMatch<typeof deleteMediaResultSchema, Types.DeleteMediaResult>,
  AssertContractMatch<typeof createTagInputSchema, Types.CreateTagInput>,
  AssertContractMatch<typeof renameTagInputSchema, Types.RenameTagInput>,
  AssertContractMatch<typeof aliasInputSchema, Types.AliasInput>,
  AssertContractMatch<typeof tagRevisionInputSchema, Types.TagRevisionInput>,
  AssertContractMatch<typeof tagMutationResultSchema, Types.TagMutationResult>,
  AssertContractMatch<typeof setMediaTagsInputSchema, Types.SetMediaTagsInput>,
  AssertContractMatch<typeof setMediaTagsResultSchema, Types.SetMediaTagsResult>,
  AssertContractMatch<typeof previewMergeInputSchema, Types.PreviewMergeInput>,
  AssertContractMatch<typeof mergePreviewResultSchema, Types.MergePreviewResult>,
  AssertContractMatch<typeof mergeTagsInputSchema, Types.MergeTagsInput>,
  AssertContractMatch<typeof mergeTagsResultSchema, Types.MergeTagsResult>,
  AssertContractMatch<typeof opsStatusSchema, Types.OpsStatus>,
  AssertContractMatch<typeof createBackupInputSchema, Types.CreateBackupInput>,
  AssertContractMatch<typeof createBackupResultSchema, Types.CreateBackupResult>,
  AssertContractMatch<typeof exportMappingReportInputSchema, Types.ExportMappingReportInput>,
  AssertContractMatch<typeof exportMappingReportResultSchema, Types.ExportMappingReportResult>,
  AssertContractMatch<typeof scanStagingResultSchema, Types.ScanStagingResult>,
  AssertContractMatch<typeof ingestionManifestListSchema, Types.IngestionManifest[]>,
  AssertContractMatch<typeof ingestionTaskListSchema, Types.IngestionTask[]>,
  AssertContractMatch<typeof fetchIngestionMetadataInputSchema, Types.FetchIngestionMetadataInput>,
  AssertContractMatch<typeof fetchedMetadataCandidateSchema, Types.FetchedMetadataCandidate>,
  AssertContractMatch<typeof reviewIngestionInputSchema, Types.ReviewIngestionInput>,
  AssertContractMatch<typeof reviewIngestionResultSchema, Types.ReviewIngestionResult>,
  AssertContractMatch<typeof commitIngestionInputSchema, Types.CommitIngestionInput>,
  AssertContractMatch<typeof commitIngestionResultSchema, Types.CommitIngestionResult>,
  AssertContractMatch<typeof reconcileIngestionResultSchema, Types.ReconcileIngestionResult>,
  AssertContractMatch<typeof openStagingFileInputSchema, Types.OpenStagingFileInput>,
  AssertContractMatch<typeof deleteStagingFileInputSchema, Types.DeleteStagingFileInput>,
  AssertContractMatch<typeof deleteStagingFileResultSchema, Types.DeleteStagingFileResult>,
  AssertContractMatch<typeof previewManifestPerformersInputSchema, Types.PreviewManifestPerformersInput>,
  AssertContractMatch<typeof manifestPerformerPreviewSchema, Types.ManifestPerformerPreview>,
  AssertContractMatch<typeof previewTagNamesInputSchema, Types.PreviewTagNamesInput>,
  AssertContractMatch<typeof normalTagPreviewListSchema, Types.NormalTagPreviewEntry[]>,
  AssertContractMatch<typeof performerAliasListSchema, Types.PerformerAliasRecord[]>,
  AssertContractMatch<typeof upsertPerformerAliasInputSchema, Types.UpsertPerformerAliasInput>,
  AssertContractMatch<typeof upsertPerformerAliasResultSchema, Types.UpsertPerformerAliasResult>,
  AssertContractMatch<typeof deletePerformerAliasInputSchema, Types.DeletePerformerAliasInput>,
  AssertContractMatch<typeof deletePerformerAliasResultSchema, Types.DeletePerformerAliasResult>,
  AssertContractMatch<typeof listPerformerReviewInputSchema, Types.ListPerformerReviewInput>,
  AssertContractMatch<typeof performerReviewListSchema, Types.PerformerReviewItem[]>,
  AssertContractMatch<typeof resolvePerformerReviewInputSchema, Types.ResolvePerformerReviewInput>,
  AssertContractMatch<typeof resolvePerformerReviewResultSchema, Types.ResolvePerformerReviewResult>,
  AssertContractMatch<typeof promotePerformerTagInputSchema, Types.PromotePerformerTagInput>,
  AssertContractMatch<typeof promotePerformerTagResultSchema, Types.PromotePerformerTagResult>,
  AssertContractMatch<typeof fetchBackfillMetadataInputSchema, Types.FetchBackfillMetadataInput>,
  AssertContractMatch<typeof fetchBackfillMetadataResultSchema, Types.FetchBackfillMetadataResult>,
  AssertContractMatch<typeof applyMediaBackfillInputSchema, Types.ApplyMediaBackfillInput>,
  AssertContractMatch<typeof applyMediaBackfillResultSchema, Types.ApplyMediaBackfillResult>,
];

type AssertAllTrue<T extends readonly true[]> = T;

export type MediaLibraryRemoteContractTypeCheck = AssertAllTrue<_VerifyContractTypes>;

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
