// ---------------------------------------------------------------------------
// RPC Contract Types (single source of truth: `src/contracts/remote.ts`)
// ---------------------------------------------------------------------------

export type {
  AliasInput,
  AmbiguousAliasWarning,
  ApplyMediaBackfillInput,
  ApplyMediaBackfillResult,
  ApplyMediaBackfillSuccess,
  BackfillPerformerAutoMatch,
  BackfillPerformerDecision,
  BackfillPerformerEvaluation,
  BackfillPerformerPending,
  BackfillRemoteMetadata,
  BackfillSuggestedFields,
  BackupKind,
  CatalogMatchMode,
  CommitIngestionInput,
  CommitIngestionResult,
  CreateBackupInput,
  CreateBackupResult,
  CreateTagInput,
  DegradedModeState,
  DeleteMediaErrorCode,
  DeleteMediaInput,
  DeleteMediaResult,
  DeletePerformerAliasInput,
  DeletePerformerAliasResult,
  DeleteStagingFileErrorCode,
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
  IngestionManifestTag,
  IngestionPhase,
  IngestionReviewDecision,
  IngestionState,
  IngestionTask,
  IngestionTaskOp,
  IngestionTaskStatus,
  LibraryOverview,
  ListPerformerReviewInput,
  ListTagsInput,
  ListTagsResult,
  M1TestMediaItem,
  ManagedBackupEntry,
  ManifestPerformerPreview,
  MappingReportFormat,
  MediaActionErrorCode,
  MediaActionResult,
  MediaDetailItem,
  MediaFileStatus,
  MediaRevisionExpectation,
  MediaRootConfig,
  MediaSearchItem,
  MediaSortField,
  MediaSortOrder,
  MediaTagChip,
  MergePreviewResult,
  MergePreviewSuccess,
  MergeTagsInput,
  MergeTagsResult,
  MergeTagsSuccess,
  MoveMediaErrorCode,
  MoveMediaInput,
  MoveMediaResult,
  MutationError,
  MutationErrorCode,
  MutationItemFailure,
  NormalTagPreviewEntry,
  OpenStagingFileInput,
  OpsStatus,
  PerformerAliasPolicy,
  PerformerAliasRecord,
  PerformerCandidateTag,
  PerformerPreviewEntry,
  PerformerResolutionMode,
  PerformerReviewItem,
  PerformerReviewReason,
  PerformerReviewStatus,
  PerformerSkippedEntry,
  PreviewManifestPerformersInput,
  PreviewMergeInput,
  PreviewTagNamesInput,
  PromotePerformerTagInput,
  PromotePerformerTagResult,
  ReconcileIngestionResult,
  RenameTagInput,
  ResolvePerformerReviewInput,
  ResolvePerformerReviewResult,
  ReviewIngestionInput,
  ReviewIngestionResult,
  ScanStagingResult,
  SearchMediaInput,
  SearchMediaResult,
  SetMediaTagsInput,
  SetMediaTagsResult,
  SetMediaTagsSuccess,
  SpikeStatus,
  StagingFileItem,
  TagMutationResult,
  TagMutationSuccess,
  TagRevisionInput,
  TagSummary,
  UpsertPerformerAliasInput,
  UpsertPerformerAliasResult,
} from './contracts/remote.ts';

// ---------------------------------------------------------------------------
// Shared Pure Runtime Helpers & Non-RPC Lookup Route Types
// ---------------------------------------------------------------------------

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

/**
 * Deterministic normalization for normal tag names/aliases (`Issue #71`).
 * Matches Host `normalizeLabel` / `normalizeLookupKey` (trim, collapse whitespace, lowercase).
 */
export function normalizeTagName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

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
