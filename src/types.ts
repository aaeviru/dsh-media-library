export interface MediaRootConfig {
  readonly rootId: string;
  readonly label: string;
  readonly canonicalUncRoot: string;
  readonly enabled: boolean;
}

export interface M1TestMediaItem {
  readonly mediaId: string;
  readonly rootId: string;
  readonly relativePath: string;
  readonly label: string;
  readonly scenario: 'basic' | 'spaces' | 'cjk' | 'comma' | 'long_path' | 'missing_file';
}

export type MediaActionErrorCode =
  | 'UNKNOWN_MEDIA_ID'
  | 'UNMAPPED_ROOT'
  | 'DISABLED_ROOT'
  | 'INVALID_UNC_ROOT'
  | 'INVALID_RELATIVE_PATH'
  | 'PATH_TRAVERSAL_REJECTED'
  | 'FILE_NOT_FOUND'
  | 'NAS_OFFLINE_OR_TIMEOUT'
  | 'PERMISSION_DENIED'
  | 'OPENER_FAILED';

export type MediaActionResult =
  | {
      readonly ok: true;
      readonly mediaId: string;
      readonly action: 'open' | 'reveal';
      readonly resolvedUncPath: string;
      readonly elapsedMs: number;
    }
  | {
      readonly ok: false;
      readonly mediaId: string;
      readonly action: 'open' | 'reveal';
      readonly code: MediaActionErrorCode;
      readonly message: string;
      readonly resolvedUncPath?: string;
      readonly elapsedMs: number;
    };

export interface SpikeStatus {
  readonly platform: string;
  readonly nodeVersion: string;
  readonly nodeSqliteAvailable: boolean;
  readonly localDataDir: string;
  readonly localDatabasePath: string;
  readonly spikeOverridePath: string;
  readonly activeUncRoot: string;
  readonly ingestionTargetSubdir?: string | undefined;
  readonly ingestionAutoDateSubdir?: boolean | undefined;
  readonly roots: readonly MediaRootConfig[];
  readonly items: readonly M1TestMediaItem[];
}

export type CatalogMatchMode = 'exact' | 'prefix';

export type MediaSortField = 'media_date' | 'added_at' | 'catalog_number' | 'filename';
export type MediaSortOrder = 'desc' | 'asc';

export type MediaFileStatus =
  | 'indexed'
  | 'missing'
  | 'offline'
  | 'unmapped'
  | 'permission_denied';

export interface TagSummary {
  readonly id: number;
  readonly name: string;
  readonly normalizedName: string;
  readonly shorthand: string | null;
  readonly aliases: readonly string[];
  readonly mediaCount: number;
  readonly revision: number;
  readonly archived: boolean;
  readonly mergedIntoId: number | null;
}

export interface AmbiguousAliasWarning {
  readonly normalizedAlias: string;
  readonly matchingTags: ReadonlyArray<{
    readonly id: number;
    readonly name: string;
  }>;
}

export interface ListTagsInput {
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
  /** Archived tags are hidden unless explicitly requested (`B5`). */
  readonly includeArchived?: boolean | undefined;
}

export interface ListTagsResult {
  readonly tags: readonly TagSummary[];
  readonly ambiguousAliases: readonly AmbiguousAliasWarning[];
}

export interface MediaTagChip {
  readonly id: number;
  readonly name: string;
  readonly shorthand: string | null;
}

export interface MediaSearchItem {
  readonly mediaId: string;
  readonly id: number;
  readonly rootId: string;
  readonly relativePath: string;
  readonly filename: string;
  readonly extension: string;
  readonly title: string | null;
  readonly catalogNumber: string | null;
  readonly mediaDate: string | null;
  readonly addedAt: string | null;
  readonly status: MediaFileStatus;
  readonly revision: number;
  readonly tags: readonly MediaTagChip[];
}

export interface MediaDetailItem extends MediaSearchItem {
  readonly catalogSource: string | null;
  readonly dateSource: string | null;
  readonly textFields: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly isMultiline: boolean;
  }>;
}

export interface SearchMediaInput {
  readonly text?: string | undefined;
  readonly catalogNumber?: string | undefined;
  readonly catalogMatchMode?: CatalogMatchMode | undefined;
  readonly tagIds?: readonly number[] | undefined;
  readonly tagNamesOrAliases?: readonly string[] | undefined;
  readonly untaggedOnly?: boolean | undefined;
  readonly dateFrom?: string | undefined;
  readonly dateTo?: string | undefined;
  readonly sortBy?: MediaSortField | undefined;
  readonly sortOrder?: MediaSortOrder | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

export interface SearchMediaResult {
  readonly items: readonly MediaSearchItem[];
  readonly nextCursor: string | null;
  readonly totalMatching: number;
  readonly elapsedMs: number;
  readonly resolvedTagIds: readonly number[];
  readonly unresolvedTagQueries: readonly string[];
  readonly ambiguousAliases: readonly AmbiguousAliasWarning[];
}

export interface GetMediaInput {
  readonly mediaId: string;
}

export interface LibraryOverview {
  readonly databasePath: string;
  readonly databaseExists: boolean;
  readonly schemaVersion: number;
  readonly activeUncRoot: string;
  readonly defaultTagStudioSourcePath: string;
  readonly counts: {
    readonly mediaFiles: number;
    readonly tags: number;
    readonly tagAliases: number;
    readonly mediaTags: number;
    readonly importRuns: number;
  };
  readonly lastImport: {
    readonly finishedAt: string;
    readonly status: string;
    readonly sourceFingerprint: string;
    readonly importedEntries: number;
    readonly skippedSidecarEntries: number;
    readonly importedTags: number;
  } | null;
}

export interface ImportTagStudioInput {
  readonly sourceDbPath?: string | undefined;
  readonly uncRoot?: string | undefined;
  readonly force?: boolean | undefined;
}

export interface ImportTagStudioResult {
  readonly ok: boolean;
  readonly status: 'succeeded' | 'already_imported' | 'failed';
  readonly message: string;
  readonly importedEntries: number;
  readonly skippedSidecarEntries: number;
  readonly importedTags: number;
  readonly importedMediaTags: number;
  readonly sourceSha256: string;
}

export type MutationErrorCode =
  | 'IN_PROGRESS'
  | 'INVALID_INPUT'
  | 'TAG_NOT_FOUND'
  | 'MEDIA_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'TAG_NAME_CONFLICT'
  | 'ALIAS_CONFLICT'
  | 'ALIAS_NOT_FOUND'
  | 'BATCH_TOO_LARGE'
  | 'TAG_IN_USE'
  | 'MERGE_WOULD_CREATE_CYCLE'
  | 'TAG_ARCHIVED'
  | 'TAG_NOT_ARCHIVED'
  | 'READ_ONLY_DEGRADED'
  | 'INTERNAL_ERROR';

/** One failing item of a rejected batch (all-or-nothing, so nothing was written). */
export interface MutationItemFailure {
  readonly mediaId: string | null;
  readonly tagId: number | null;
  readonly code: MutationErrorCode;
  readonly message: string;
}

export interface MutationError {
  readonly ok: false;
  readonly code: MutationErrorCode;
  readonly message: string;
  readonly failures: readonly MutationItemFailure[];
}

export interface CreateTagInput {
  readonly name: string;
}

export interface RenameTagInput {
  readonly tagId: number;
  readonly name: string;
  readonly expectedRevision: number;
}

export interface AliasInput {
  readonly tagId: number;
  readonly alias: string;
  readonly expectedRevision: number;
}

export interface TagRevisionInput {
  readonly tagId: number;
  readonly expectedRevision: number;
}

export interface TagMutationSuccess {
  readonly ok: true;
  readonly tagId: number;
  readonly revision: number;
  readonly mutationId: number;
}

export type TagMutationResult = TagMutationSuccess | MutationError;

export interface MediaRevisionExpectation {
  readonly mediaId: string;
  readonly revision: number;
}

export interface SetMediaTagsInput {
  readonly mediaIds: readonly string[];
  readonly addTagIds?: readonly number[] | undefined;
  readonly removeTagIds?: readonly number[] | undefined;
  /** Optional optimistic check against the revision shown in search results. */
  readonly expectedMediaRevisions?: readonly MediaRevisionExpectation[] | undefined;
}

export interface SetMediaTagsSuccess {
  readonly ok: true;
  readonly mutationId: number;
  readonly mediaCount: number;
  readonly added: number;
  readonly removed: number;
  readonly unchanged: number;
}

export type SetMediaTagsResult = SetMediaTagsSuccess | MutationError;

export interface PreviewMergeInput {
  /** Tag A: survives the merge. */
  readonly targetTagId: number;
  /** Tag B: archived with `merged_into_id = A`. */
  readonly sourceTagId: number;
}

export interface MergeTagsInput extends PreviewMergeInput {
  readonly expectedTargetRevision: number;
  readonly expectedSourceRevision: number;
}

export interface MergePreviewSuccess {
  readonly ok: true;
  readonly targetTagId: number;
  readonly sourceTagId: number;
  readonly targetRevision: number;
  readonly sourceRevision: number;
  /** Media items carrying tag B (affected by the merge). */
  readonly affectedMedia: number;
  /** Media items carrying both A and B (deduplicated). */
  readonly dedupedMedia: number;
  readonly aliasesMigrated: number;
  readonly aliasesConflicting: number;
  readonly parentEdgesMigrated: number;
  readonly parentEdgesDeduped: number;
  readonly performerAliasesMigrated?: number | undefined;
  readonly performerAliasesDeduped?: number | undefined;
  readonly wouldCreateCycle: boolean;
}

export type MergePreviewResult = MergePreviewSuccess | MutationError;

export interface MergeTagsSuccess {
  readonly ok: true;
  readonly mutationId: number;
  readonly targetTagId: number;
  readonly targetRevision: number;
  readonly sourceTagId: number;
  readonly sourceRevision: number;
  readonly migratedMediaTags: number;
  readonly dedupedMediaTags: number;
  readonly aliasesMigrated: number;
  readonly aliasesDropped: number;
  readonly parentEdgesMigrated: number;
  readonly performerAliasesMigrated?: number | undefined;
  readonly performerAliasesDeduped?: number | undefined;
}

export type MergeTagsResult = MergeTagsSuccess | MutationError;

// ---------------------------------------------------------------------------
// Issue #6 M3: Backup, Restore, Degraded Mode & Portable Mapping Export
// ---------------------------------------------------------------------------

export type BackupKind = 'daily' | 'pre-migrate';

export interface ManagedBackupEntry {
  readonly filename: string;
  readonly path: string;
  readonly kind: BackupKind;
  readonly size: number;
  readonly mtimeIso: string;
}

export interface DegradedModeState {
  readonly degraded: boolean;
  readonly reason: string | null;
  readonly schemaVersion: number;
  readonly supportedMaxVersion: number;
  readonly healthOk: boolean;
  readonly checkedAt: string;
}

export interface OpsStatus {
  readonly localDataDir: string;
  readonly localDatabasePath: string;
  readonly backupDir: string;
  readonly nasBackupDir: string | null;
  readonly dailyRetentionCount: number;
  readonly preMigrateRetentionCount: number;
  readonly autoDailyBackup: boolean;
  readonly lastAutoBackupAt: string | null;
  readonly lastBackupSha256: string | null;
  readonly degradedState: DegradedModeState;
  readonly backups: readonly ManagedBackupEntry[];
}

export interface CreateBackupInput {
  readonly reason?: 'manual' | 'daily' | undefined;
}

export interface CreateBackupResult {
  readonly ok: boolean;
  readonly backupPath?: string | undefined;
  readonly sha256?: string | undefined;
  readonly size?: number | undefined;
  readonly prunedCount?: number | undefined;
  readonly nasCopyPath?: string | null | undefined;
  readonly nasCopyWarning?: string | null | undefined;
  readonly error?: string | undefined;
}

export type MappingReportFormat = 'json' | 'csv';

export interface ExportMappingReportInput {
  readonly format: MappingReportFormat;
}

export interface ExportMappingReportResult {
  readonly ok: boolean;
  readonly format: MappingReportFormat;
  readonly filename: string;
  readonly mimeType: string;
  readonly rowCount: number;
  readonly sha256: string;
  readonly content: string;
  readonly error?: string | undefined;
}

// ---------------------------------------------------------------------------
// Issue #7 M4: Recoverable Media Ingestion & Metadata Lookup
// ---------------------------------------------------------------------------

export type IngestionState = 'planned' | 'reviewed' | 'moving' | 'indexed' | 'failed';
export type IngestionReviewDecision = 'pending' | 'approved' | 'rejected';

export interface StagingFileItem {
  readonly filename: string;
  readonly relativePath: string;
  readonly tempPath: string;
  readonly targetRelativePath: string;
  readonly fileSize: number;
  readonly mtimeIso: string;
  readonly catalogNumber: string | null;
  readonly manifestId: number | null;
  readonly state: IngestionState | null;
  readonly reviewDecision: IngestionReviewDecision | null;
}

export interface IngestionManifestTag {
  readonly tagId?: number | undefined;
  readonly name: string;
}

export interface IngestionManifest {
  readonly id: number;
  readonly sourceId: string;
  readonly tempPath: string;
  readonly targetRootId: string;
  readonly targetRelativePath: string;
  readonly filename: string;
  readonly title: string | null;
  readonly catalogNumber: string | null;
  readonly mediaDate: string | null;
  readonly actresses: readonly string[];
  readonly tags: readonly IngestionManifestTag[];
  readonly metadataSource: string | null;
  readonly checksumSha256: string;
  readonly fileSize: number;
  readonly state: IngestionState;
  readonly reviewDecision: IngestionReviewDecision;
  readonly lastError: string | null;
  readonly indexedMediaId: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ScanStagingResult {
  readonly ok: boolean;
  readonly stagingDir: string;
  readonly targetRootId: string;
  readonly targetSubdir: string;
  readonly autoDateSubdir?: boolean | undefined;
  readonly elapsedMs: number;
  readonly files: readonly StagingFileItem[];
  readonly manifests: readonly IngestionManifest[];
  readonly error?: string | undefined;
}

/**
 * Parse a strict calendar ISO date (`YYYY-MM-DD`) into `{ year, month }`.
 * Returns `null` for empty, malformed, or non-existent calendar dates (e.g. `2025-02-30`).
 */
export function parseIsoYearMonth(
  mediaDate: string | null | undefined,
): { readonly year: string; readonly month: string } | null {
  if (typeof mediaDate !== 'string') return null;
  const trimmed = mediaDate.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const yearNum = Number(match[1]);
  const monthNum = Number(match[2]);
  const dayNum = Number(match[3]);
  if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return null;
  const check = new Date(0);
  check.setUTCFullYear(yearNum, monthNum - 1, dayNum);
  check.setUTCHours(0, 0, 0, 0);
  if (
    check.getUTCFullYear() !== yearNum ||
    check.getUTCMonth() !== monthNum - 1 ||
    check.getUTCDate() !== dayNum
  ) {
    return null;
  }
  return { year: match[1]!, month: match[2]! };
}

export interface FetchIngestionMetadataInput {
  readonly manifestId?: number | undefined;
  readonly relativePath?: string | undefined;
}

export interface FetchedMetadataCandidate {
  readonly ok: boolean;
  readonly provider: string | null;
  readonly category: 'ok' | 'not_found' | 'auth_or_blocked' | 'rate_limited' | 'transient_http' | 'transient_network' | 'parse_error' | 'client_error' | 'no_code';
  readonly reason: string;
  readonly sourceUrl: string;
  readonly title: string | null;
  readonly writer: string | null;
  readonly actresses: readonly string[];
  readonly mediaDate: string | null;
  readonly candidateTags: readonly string[];
  readonly manifest: IngestionManifest | null;
}

export interface ReviewIngestionInput {
  readonly manifestId?: number | undefined;
  readonly relativePath?: string | undefined;
  readonly decision: 'approved' | 'rejected';
  readonly title?: string | undefined;
  readonly catalogNumber?: string | undefined;
  readonly mediaDate?: string | undefined;
  readonly tagIds?: readonly number[] | undefined;
  readonly newTagNames?: readonly string[] | undefined;
}

export interface ReviewIngestionResult {
  readonly ok: boolean;
  readonly code?: MutationErrorCode | 'MANIFEST_NOT_FOUND' | undefined;
  readonly message?: string | undefined;
  readonly manifest?: IngestionManifest | null | undefined;
}

export interface CommitIngestionInput {
  readonly manifestId: number;
}

export interface OpenStagingFileInput {
  readonly relativePath: string;
}

export type DeleteStagingFileErrorCode =
  | 'INVALID_INPUT'
  | 'MANIFEST_NOT_FOUND'
  | 'PATH_MISMATCH'
  | 'PATH_TRAVERSAL_REJECTED'
  | 'INVALID_UNC_ROOT'
  | 'ALREADY_INDEXED'
  | 'IN_PROGRESS'
  | 'FILE_NOT_FOUND'
  | 'FILE_CHANGED'
  | 'READ_ONLY_DEGRADED'
  | 'TRASH_MOVE_FAILED';

export interface DeleteStagingFileInput {
  readonly manifestId?: number | undefined;
  readonly relativePath?: string | undefined;
  readonly expectedFileSize: number;
}

export interface DeleteStagingFileResult {
  readonly ok: boolean;
  readonly code?: DeleteStagingFileErrorCode | undefined;
  readonly message: string;
  readonly deletedManifestId?: number | null | undefined;
  readonly trashRelativePath?: string | undefined;
  readonly fileSize?: number | undefined;
}

export interface CommitIngestionResult {
  readonly activeTask?: IngestionTask | undefined;
  readonly ok: boolean;
  readonly code?: 'REVIEW_REQUIRED' | 'PERFORMER_REVIEW_REQUIRED' | 'READ_ONLY_DEGRADED' | 'MANIFEST_NOT_FOUND' | 'MOVE_FAILED' | 'INDEX_FAILED' | 'CHECKSUM_MISMATCH' | 'IN_PROGRESS' | MediaActionErrorCode | undefined;
  readonly message: string;
  readonly idempotentReplay?: boolean | undefined;
  readonly mediaId?: number | null | undefined;
  readonly warning?: string | null | undefined;
  readonly manifest?: IngestionManifest | null | undefined;
}

export type IngestionTaskOp = 'fetch' | 'commit' | 'reconcile';
export type IngestionTaskStatus = 'running' | 'succeeded' | 'failed' | 'interrupted';

export type IngestionPhase = 'validation' | 'rename' | 'copy' | 'hash' | 'quick_check' | 'index' | 'cleanup';

export interface IngestionTask {
  readonly phase: IngestionPhase;
  readonly phaseStartedAt: string;
  readonly waitingWarning: boolean;
  readonly id: number;
  readonly targetKey: string;
  readonly op: IngestionTaskOp;
  readonly status: IngestionTaskStatus;
  readonly message: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface ReconcileIngestionResult {
  readonly activeTask?: IngestionTask | undefined;
  readonly ok: boolean;
  readonly reconciledCount: number;
  readonly copiedNotDeletedFixed: number;
  readonly movedNotIndexedFixed: number;
  readonly indexedButMissingMarked: number;
  readonly errors: readonly string[];
  readonly manifests: readonly IngestionManifest[];
}

// ---------------------------------------------------------------------------
// Issue #8 M4: Performer Alias Resolution & Review Queue
// ---------------------------------------------------------------------------

export type PerformerAliasPolicy = 'auto' | 'always_ask';
export type PerformerReviewReason = 'unknown' | 'ambiguous' | 'archived_target';
export type PerformerReviewStatus = 'pending' | 'resolved' | 'skipped';
export type PerformerResolutionMode = 'bind_existing' | 'create_performer_tag' | 'skip';

/**
 * Deterministic normalization for performer names (`Issue #8 B1`):
 * - NFKC (normalizes fullwidth/halfwidth Latin, halfwidth Katakana, composed/decomposed Unicode)
 * - Strips control characters, collapses all whitespace (including fullwidth U+3000), trims, and case-folds.
 */
export function normalizePerformerName(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\s\u3000]+/g, ' ')
    .trim()
    .toLowerCase();
}

export interface PerformerAliasRecord {
  readonly id: number;
  readonly normalizedName: string;
  readonly rawAlias: string;
  readonly tagId: number;
  readonly tagName: string;
  readonly tagKind: string;
  readonly targetArchived: boolean;
  readonly needsRemediation: boolean;
  readonly policy: PerformerAliasPolicy;
  readonly isAmbiguous: boolean;
  readonly note: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PerformerCandidateTag {
  readonly id: number;
  readonly name: string;
  readonly kind: string;
}

export interface PerformerReviewItem {
  readonly id: number;
  readonly manifestId: number | null;
  readonly manifestFilename: string | null;
  readonly mediaId: number | null;
  readonly rawName: string;
  readonly normalizedName: string;
  readonly reason: PerformerReviewReason;
  readonly candidateTags: readonly PerformerCandidateTag[];
  readonly status: PerformerReviewStatus;
  readonly resolutionMode: PerformerResolutionMode | null;
  readonly resolvedTagId: number | null;
  readonly resolvedTagName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PerformerPreviewEntry {
  readonly reviewId: number | null;
  readonly rawName: string;
  readonly normalizedName: string;
  readonly tagId: number;
  readonly tagName: string;
  readonly source: 'performer-rule' | 'manual';
  readonly confidence: number | null;
  readonly resolutionMode: PerformerResolutionMode | null;
  readonly alreadyManual: boolean;
}

export interface PerformerSkippedEntry {
  readonly reviewId: number;
  readonly rawName: string;
  readonly normalizedName: string;
}

/**
 * Deterministic normalization for normal tag names/aliases (`Issue #71`).
 * Matches Host `normalizeLabel` / `normalizeLookupKey` (trim, collapse whitespace, lowercase).
 */
export function normalizeTagName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

export interface NormalTagPreviewEntry {
  readonly rawName: string;
  readonly matchedTagId: number | null;
  readonly matchedTagName: string | null;
  readonly matchedVia: 'name' | 'alias' | 'new';
}

export interface PreviewTagNamesInput {
  readonly names: readonly string[];
}

export interface ManifestPerformerPreview {
  readonly manifestId: number;
  readonly canCommit: boolean;
  readonly autoMatched: readonly PerformerPreviewEntry[];
  readonly humanResolved: readonly PerformerPreviewEntry[];
  readonly skipped: readonly string[];
  readonly skippedEntries: readonly PerformerSkippedEntry[];
  readonly pendingReview: readonly PerformerReviewItem[];
  readonly normalTags: readonly NormalTagPreviewEntry[];
}

export interface PreviewManifestPerformersInput {
  readonly manifestId: number;
}

export interface UpsertPerformerAliasInput {
  readonly rawAlias: string;
  readonly tagId: number;
  readonly policy?: PerformerAliasPolicy | undefined;
  readonly note?: string | undefined;
}

export interface UpsertPerformerAliasResult {
  readonly ok: boolean;
  readonly code?: MutationErrorCode | undefined;
  readonly message?: string | undefined;
  readonly alias?: PerformerAliasRecord | null | undefined;
}

export interface DeletePerformerAliasInput {
  readonly aliasId: number;
}

export interface DeletePerformerAliasResult {
  readonly ok: boolean;
  readonly code?: MutationErrorCode | undefined;
  readonly message?: string | undefined;
}

export interface ListPerformerReviewInput {
  readonly status?: PerformerReviewStatus | 'all' | undefined;
  readonly manifestId?: number | undefined;
}

export interface ResolvePerformerReviewInput {
  readonly reviewId?: number | undefined;
  readonly manifestId?: number | undefined;
  readonly rawName?: string | undefined;
  readonly mode: PerformerResolutionMode;
  readonly tagId?: number | undefined;
  readonly newTagName?: string | undefined;
  readonly rememberRule?: boolean | undefined;
  readonly rulePolicy?: PerformerAliasPolicy | undefined;
}

export interface ResolvePerformerReviewResult {
  readonly ok: boolean;
  readonly code?: MutationErrorCode | 'REVIEW_NOT_FOUND' | undefined;
  readonly message?: string | undefined;
  readonly item?: PerformerReviewItem | null | undefined;
  readonly createdTagId?: number | null | undefined;
}

export interface PromotePerformerTagInput {
  readonly mediaId: string;
  readonly tagId: number;
}

export interface PromotePerformerTagResult {
  readonly ok: boolean;
  readonly code?: MutationErrorCode | undefined;
  readonly message?: string | undefined;
  readonly promoted?: boolean | undefined;
}

export type MoveMediaErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_TARGET_SUBDIR'
  | 'MEDIA_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'SAME_TARGET'
  | 'TARGET_EXISTS'
  | 'UNMAPPED_ROOT'
  | 'DISABLED_ROOT'
  | 'INVALID_UNC_ROOT'
  | 'INVALID_RELATIVE_PATH'
  | 'PATH_TRAVERSAL_REJECTED'
  | 'FILE_NOT_FOUND'
  | 'IN_PROGRESS'
  | 'READ_ONLY_DEGRADED'
  | 'MOVE_FAILED';

export interface MoveMediaInput {
  readonly mediaId: string;
  readonly targetSubdir: string;
  readonly expectedRevision: number;
}

export interface MoveMediaResult {
  readonly ok: boolean;
  readonly code?: MoveMediaErrorCode | undefined;
  readonly message: string;
  readonly mediaId?: string | undefined;
  readonly rootId?: string | undefined;
  readonly previousRelativePath?: string | undefined;
  readonly relativePath?: string | undefined;
  readonly revision?: number | undefined;
  readonly mutationId?: number | undefined;
}

export type DeleteMediaErrorCode =
  | 'INVALID_INPUT'
  | 'MEDIA_NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'UNMAPPED_ROOT'
  | 'DISABLED_ROOT'
  | 'INVALID_UNC_ROOT'
  | 'INVALID_RELATIVE_PATH'
  | 'PATH_TRAVERSAL_REJECTED'
  | 'FILE_NOT_FOUND'
  | 'IN_PROGRESS'
  | 'READ_ONLY_DEGRADED'
  | 'TRASH_MOVE_FAILED';

export interface DeleteMediaInput {
  readonly mediaId: string;
  readonly expectedRevision: number;
}

export interface DeleteMediaResult {
  readonly ok: boolean;
  readonly code?: DeleteMediaErrorCode | undefined;
  readonly message: string;
  readonly mediaId?: string | undefined;
  readonly deletedTagCount?: number | undefined;
  readonly trashRelativePath?: string | undefined;
  readonly fileSize?: number | undefined;
  readonly mutationId?: number | undefined;
}

// ---------------------------------------------------------------------------
// Issue #66: Metadata Backfill v1 (Indexed FC2 Videos)
// ---------------------------------------------------------------------------

export interface BackfillPerformerAutoMatch {
  readonly rawName: string;
  readonly normalizedName: string;
  readonly tagId: number;
  readonly tagName: string;
  readonly alreadyAssigned: boolean;
  readonly alreadyManual: boolean;
}

export interface BackfillPerformerPending {
  readonly rawName: string;
  readonly normalizedName: string;
  readonly reason: PerformerReviewReason;
  readonly candidateTags: readonly PerformerCandidateTag[];
}

export interface BackfillPerformerEvaluation {
  readonly autoMatched: readonly BackfillPerformerAutoMatch[];
  readonly pending: readonly BackfillPerformerPending[];
}

export interface FetchBackfillMetadataInput {
  readonly mediaId: string;
  readonly catalogCodeOverride?: string | undefined;
}

export interface BackfillRemoteMetadata {
  readonly title: string | null;
  readonly writer: string | null;
  readonly mediaDate: string | null;
  readonly actresses: readonly string[];
  readonly candidateTags: readonly string[];
}

export interface BackfillSuggestedFields {
  readonly title: string | null;
  readonly catalogNumber: string | null;
  readonly mediaDate: string | null;
}

export interface FetchBackfillMetadataResult {
  readonly ok: boolean;
  readonly code?: 'INVALID_INPUT' | 'MEDIA_NOT_FOUND' | 'PATH_TRAVERSAL_REJECTED' | 'REVISION_CONFLICT' | undefined;
  readonly category: FetchedMetadataCandidate['category'];
  readonly reason: string;
  readonly provider: string | null;
  readonly sourceUrl: string;
  readonly resolvedCode: string | null;
  readonly media: MediaDetailItem | null;
  readonly remote: BackfillRemoteMetadata | null;
  readonly suggested: BackfillSuggestedFields | null;
  readonly candidateTagPreviews: readonly NormalTagPreviewEntry[];
  readonly performers: BackfillPerformerEvaluation;
}

export type BackfillPerformerDecision =
  | {
      readonly rawName: string;
      readonly mode: 'auto';
      readonly tagId: number;
    }
  | {
      readonly rawName: string;
      readonly mode: 'bind_existing';
      readonly tagId: number;
      readonly rememberRule?: boolean | undefined;
      readonly rulePolicy?: PerformerAliasPolicy | undefined;
    }
  | {
      readonly rawName: string;
      readonly mode: 'create_performer_tag';
      readonly newTagName?: string | undefined;
      readonly rememberRule?: boolean | undefined;
      readonly rulePolicy?: PerformerAliasPolicy | undefined;
    }
  | {
      readonly rawName: string;
      readonly mode: 'skip';
    };

export interface ApplyMediaBackfillInput {
  readonly mediaId: string;
  readonly expectedRevision: number;
  readonly provider?: string | null | undefined;
  readonly sourceUrl?: string | null | undefined;
  readonly title?: string | null | undefined;
  readonly mediaDate?: string | null | undefined;
  readonly catalogNumber?: string | null | undefined;
  readonly addTagIds?: readonly number[] | undefined;
  readonly addTagNames?: readonly string[] | undefined;
  readonly performerDecisions?: readonly BackfillPerformerDecision[] | undefined;
}

export interface ApplyMediaBackfillSuccess {
  readonly ok: true;
  readonly mutationId: number;
  readonly mediaId: string;
  readonly revision: number;
  readonly addedTagCount: number;
  readonly createdTagIds: readonly number[];
  readonly rememberedAliases: number;
  readonly media: MediaDetailItem;
}

export type ApplyMediaBackfillResult = ApplyMediaBackfillSuccess | MutationError;

export const UNCENSORED_STUDIO_REGEX =
  /(?<![A-Za-z0-9])(\d{6}[_-]\d{2,4})[-_](1pon(?:do)?|10mu(?:sume)?|carib(?:pr)?|pacopacomama)(?![A-Za-z0-9])/i;

export const UNCENSORED_STUDIO_PREFIXES: ReadonlySet<string> = new Set([
  '1PON',
  '1PONDO',
  '10MU',
  '10MUSUME',
  'CARIB',
  'CARIBPR',
  'PACOPACOMAMA',
]);

export const IGNORED_CATALOG_PREFIXES: ReadonlySet<string> = new Set([
  'UTF',
  'ISO',
  'SHA',
  'WIN',
  'PART',
  'CD',
  'DISC',
  'DISK',
  'FPS',
  'AAC',
  'MP',
  'WMV',
  'AVI',
  'MKV',
  'VIDEO',
  'AUDIO',
  'SAMPLE',
  'H264',
  'H265',
  'X264',
  'X265',
  'HEVC',
  'AVC',
  '1080P',
  '720P',
  '480P',
  '2160P',
  'FHD',
  'UHD',
  'MP3',
  'MP4',
  'MOV',
  'FLV',
  'WEBM',
  'M4V',
  'MPG',
  'MPEG',
  'FC2',
  'PPV',
]);

export interface ParsedFc2Code {
  readonly videoId: string;
  readonly suffix: string;
  readonly code: string;
}

export type ExtractedFc2Code = ParsedFc2Code;

export interface ParsedStandardProductCode {
  readonly prefix: string;
  readonly number: string;
  readonly letterSuffix?: string | undefined;
  readonly partSuffix: string;
  readonly baseCode: string;
  readonly code: string;
  readonly baseSlug: string;
  readonly slug: string;
}

export type BackfillStandardCode = ParsedStandardProductCode;

export type MetadataLookupRoute =
  | { readonly kind: 'fc2'; readonly parsed: ParsedFc2Code }
  | { readonly kind: 'avwiki'; readonly parsed: ParsedStandardProductCode };

export type BackfillLookupRoute = MetadataLookupRoute;

const STRICT_FC2_PPV_RE = /(?<![A-Z0-9])FC2[-_ ]?PPV[-_ ]?(\d{5,9})(?:[-_](?:pt)?(\d{1,3}))?(?![A-Z0-9])/i;
const MANUAL_FC2_PREFIX_RE = /^FC2[-_ ]?(\d{5,9})(?:[-_](?:pt)?(\d{1,3}))?$/i;
const MANUAL_BARE_DIGITS_RE = /^(\d{5,9})(?:[-_](?:pt)?(\d{1,3}))?$/;
const FC2_ANY_RE = /(?<![A-Za-z0-9])FC2[\s-_]*(?:PPV[\s-_]*)?(\d{5,9})(?![A-Za-z0-9])/i;
const STANDARD_PRODUCT_CODE_RE =
  /(?<![A-Za-z0-9])(\d{0,3}[A-Za-z]{1,6}\d{0,2})[-_]([A-Za-z]{0,2})(\d{1,6})([A-Za-z]*)(?:[-_](?:(?:pt|part|cd|disc|disk)[-_]?)?(\d{1,2}))?(?![A-Za-z0-9])/gi;

function formatParsedFc2Code(videoId: string, suffix: string): ParsedFc2Code {
  return {
    videoId,
    suffix,
    code: suffix ? `FC2-PPV-${videoId}-${suffix}` : `FC2-PPV-${videoId}`,
  };
}

export function parseFc2Code(text: string): ParsedFc2Code | null {
  const match = STRICT_FC2_PPV_RE.exec(text);
  if (!match) return null;
  return formatParsedFc2Code(match[1]!, match[2] ?? '');
}

export function extractFc2CodeFromText(text: string | null | undefined): ExtractedFc2Code | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  return parseFc2Code(text);
}

export function parseStandardProductCode(text: string | null | undefined): ParsedStandardProductCode | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  if (FC2_ANY_RE.test(text) || UNCENSORED_STUDIO_REGEX.test(text)) {
    return null;
  }

  for (const match of text.matchAll(STANDARD_PRODUCT_CODE_RE)) {
    const prefix = match[1]!.toUpperCase();
    const numPrefix = (match[2] ?? '').toUpperCase();
    const rawDigits = match[3]!;
    const letterSuffix = (match[4] ?? '').toUpperCase();
    const partSuffix = match[5] ?? '';

    if (
      !/[A-Z]/.test(prefix) ||
      letterSuffix.length > 1 ||
      IGNORED_CATALOG_PREFIXES.has(prefix) ||
      UNCENSORED_STUDIO_PREFIXES.has(prefix)
    ) {
      continue;
    }
    if (prefix.length === 1 && numPrefix.length === 0 && rawDigits.length < 4) {
      continue;
    }

    const paddedDigits = rawDigits.length < 3 ? rawDigits.padStart(3, '0') : rawDigits;
    const number = `${numPrefix}${paddedDigits}`;
    const baseCode = `${prefix}-${number}`;
    const codeWithLetter = `${baseCode}${letterSuffix}`;
    const code = partSuffix ? `${codeWithLetter}-${partSuffix}` : codeWithLetter;
    const baseSlug = baseCode.toLowerCase();
    const slug = code.toLowerCase();

    return {
      prefix,
      number,
      ...(letterSuffix ? { letterSuffix } : {}),
      partSuffix,
      baseCode,
      code,
      baseSlug,
      slug,
    };
  }

  return null;
}

export const extractStandardCodeFromText = parseStandardProductCode;

export function resolveMetadataLookupRoute(text: string | null | undefined): MetadataLookupRoute | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const fc2 = parseFc2Code(text);
  if (fc2) {
    return { kind: 'fc2', parsed: fc2 };
  }
  const standard = parseStandardProductCode(text);
  if (standard) {
    return { kind: 'avwiki', parsed: standard };
  }
  return null;
}

export const extractBackfillRouteFromText = resolveMetadataLookupRoute;

export function extractFc2CodeFromMedia(fields: {
  readonly catalogNumber?: string | null | undefined;
  readonly filename?: string | null | undefined;
  readonly relativePath?: string | null | undefined;
  readonly title?: string | null | undefined;
}): ParsedFc2Code | null {
  return (
    extractFc2CodeFromText(fields.catalogNumber) ??
    extractFc2CodeFromText(fields.filename) ??
    extractFc2CodeFromText(fields.relativePath) ??
    extractFc2CodeFromText(fields.title)
  );
}

export function parseManualFc2Code(raw: string | null | undefined): ParsedFc2Code | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const strict = parseFc2Code(trimmed);
  if (strict) return strict;

  const match = MANUAL_FC2_PREFIX_RE.exec(trimmed) ?? MANUAL_BARE_DIGITS_RE.exec(trimmed);
  if (!match) return null;
  return formatParsedFc2Code(match[1]!, match[2] ?? '');
}

export function extractBackfillRouteFromMedia(fields: {
  readonly catalogNumber?: string | null | undefined;
  readonly filename?: string | null | undefined;
  readonly relativePath?: string | null | undefined;
  readonly title?: string | null | undefined;
}): MetadataLookupRoute | null {
  return (
    resolveMetadataLookupRoute(fields.catalogNumber) ??
    resolveMetadataLookupRoute(fields.filename) ??
    resolveMetadataLookupRoute(fields.relativePath) ??
    resolveMetadataLookupRoute(fields.title)
  );
}

export function parseManualBackfillRoute(raw: string | null | undefined): MetadataLookupRoute | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const fc2 = parseManualFc2Code(trimmed);
  if (fc2) {
    return { kind: 'fc2', parsed: fc2 };
  }
  return resolveMetadataLookupRoute(trimmed);
}
