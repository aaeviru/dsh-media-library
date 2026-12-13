/**
 * Pure catalog-number, lookup-route, and ISO date parsing helpers shared across Host and Client.
 * Contains zero `node:*` imports.
 */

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

const FC2_CATALOG_RE = /(?<![A-Za-z0-9])FC2[\s-_]*(?:PPV[\s-_]*)?(\d{5,8})(?![A-Za-z0-9])/i;
const NORMALIZED_UNCENSORED_STUDIO_REGEX =
  /(?<![A-Za-z0-9])(1pon(?:do)?|10mu(?:sume)?|carib(?:pr)?|pacopacomama)[-_](\d{6}[_-]\d{2,4})(?![A-Za-z0-9])/i;
const STANDARD_CATALOG_REGEX =
  /(?<![A-Za-z0-9])(\d{0,3}[A-Za-z]{1,6}\d{0,2})[-_]([A-Za-z]{0,2}\d{2,6})([A-Za-z])?(?![A-Za-z0-9])/gi;

const ISO_DATE_REGEX = /(?<!\d)((?:19|20)\d{2})[-/.](0[1-9]|1[0-2])[-/.](0[1-9]|[12]\d|3[01])(?!\d)/;
const COMPACT_DATE_REGEX = /(?<!\d)((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/;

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

/**
 * Extract and normalize a catalog number candidate:
 * - Standard & MGS/Sirouto hyphenated codes: `ABC-123`, `300MAAN-341`, `T28-513`, `T-28634`, `MBR-AA024`
 * - FC2 codes with or without PPV: `FC2-PPV-1234567`, `FC2-1476760` -> `FC2-PPV-<digits>`
 * - Date-indexed uncensored codes: `061315_01-10mu`, `052615_086-1pon`, `052215_221-caribpr`
 * Returns null if no recognizable catalog number pattern is present.
 */
export function extractCatalogNumber(text: string | null | undefined): string | null {
  if (!text) return null;

  const fc2Match = FC2_CATALOG_RE.exec(text);
  if (fc2Match) {
    return `FC2-PPV-${fc2Match[1]}`;
  }

  const uncensoredMatch = UNCENSORED_STUDIO_REGEX.exec(text);
  if (uncensoredMatch) {
    const code = uncensoredMatch[1]!.replace(/-/g, '_');
    const studio = uncensoredMatch[2]!.toUpperCase();
    return `${studio}-${code}`;
  }

  const normalizedUncensoredMatch = NORMALIZED_UNCENSORED_STUDIO_REGEX.exec(text);
  if (normalizedUncensoredMatch) {
    const studio = normalizedUncensoredMatch[1]!.toUpperCase();
    const code = normalizedUncensoredMatch[2]!.replace(/-/g, '_');
    return `${studio}-${code}`;
  }

  for (const stdMatch of text.matchAll(STANDARD_CATALOG_REGEX)) {
    const prefix = stdMatch[1]!.toUpperCase();
    const numberPart = stdMatch[2]!.toUpperCase();
    const suffix = (stdMatch[3] ?? '').toUpperCase();

    // Must contain at least one letter in prefix, and not be an ignored technical token or uncensored studio prefix.
    if (
      !/[A-Z]/.test(prefix) ||
      IGNORED_CATALOG_PREFIXES.has(prefix) ||
      UNCENSORED_STUDIO_PREFIXES.has(prefix)
    ) {
      continue;
    }
    // Single-letter prefixes (e.g. T-28634, C-2058) require at least 4 digits to avoid matching e.g. 'v-10'
    if (prefix.length === 1 && numberPart.length < 4) {
      continue;
    }
    return `${prefix}-${numberPart}${suffix}`;
  }

  return null;
}

/**
 * Extract an ISO date (`YYYY-MM-DD`) from a field or path string.
 */
export function extractIsoDate(text: string | null | undefined): string | null {
  if (!text) return null;
  const dashed = ISO_DATE_REGEX.exec(text);
  if (dashed) {
    return `${dashed[1]}-${dashed[2]}-${dashed[3]}`;
  }
  const compact = COMPACT_DATE_REGEX.exec(text);
  if (compact) {
    return `${compact[1]}-${compact[2]}-${compact[3]}`;
  }
  return null;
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
