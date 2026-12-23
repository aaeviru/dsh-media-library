import { extractCatalogNumber, parseIsoYearMonth } from '../domain/catalog-codes.ts'
import type { CatalogMatchMode, MediaSortField, MediaSortOrder } from '../types.ts'

export interface KeysetCursorPayload {
  readonly sortBy: MediaSortField
  readonly sortOrder: MediaSortOrder
  readonly isNull: 0 | 1
  readonly v: string
  readonly id: number
}

export interface SortColumnSpec {
  readonly nullExpr: string
  readonly valExpr: string
}

// Normalize mixed added_at formats (TagStudio 'YYYY-MM-DD HH:MM:SS[.ffffff]', native ISO
// 'YYYY-MM-DDTHH:MM:SS.sssZ', timezone offsets like '+09:00', or date-only 'YYYY-MM-DD') into
// canonical UTC 'YYYY-MM-DDTHH:MM:SS.<rtrimmed-fractional-digits>'. Stripping trailing fractional
// zeros without a trailing sentinel preserves arbitrary sub-millisecond precision (ms/us/ns) in
// exact lexicographic == chronological order. Guarding with a YYYY-MM-DD prefix prevents SQLite
// magic strings like 'now' from evaluating dynamically.
const ADDED_AT_TRIMMED_EXPR = "TRIM(COALESCE(mf.added_at, ''))"
const ADDED_AT_AFTER_DOT_EXPR = `SUBSTR(${ADDED_AT_TRIMMED_EXPR}, INSTR(${ADDED_AT_TRIMMED_EXPR}, '.') + 1)`
const ADDED_AT_FRAC_EXPR =
  `CASE WHEN INSTR(${ADDED_AT_TRIMMED_EXPR}, '.') > 0 ` +
  `THEN RTRIM(SUBSTR(${ADDED_AT_AFTER_DOT_EXPR}, 1, LENGTH(${ADDED_AT_AFTER_DOT_EXPR}) - LENGTH(LTRIM(${ADDED_AT_AFTER_DOT_EXPR}, '0123456789'))), '0') ` +
  `ELSE '' END`
const ADDED_AT_CANONICAL_EXPR =
  `CASE WHEN ${ADDED_AT_TRIMMED_EXPR} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' ` +
  `AND strftime('%Y-%m-%dT%H:%M:%S', ${ADDED_AT_TRIMMED_EXPR}) IS NOT NULL ` +
  `THEN strftime('%Y-%m-%dT%H:%M:%S', ${ADDED_AT_TRIMMED_EXPR}) || '.' || (${ADDED_AT_FRAC_EXPR}) ` +
  `ELSE NULL END`

export const SORT_COLUMN_SPECS: Readonly<Record<MediaSortField, SortColumnSpec>> = {
  media_date: {
    nullExpr: "CASE WHEN mf.media_date IS NULL OR mf.media_date = '' THEN 1 ELSE 0 END",
    valExpr: "COALESCE(mf.media_date, '')",
  },
  added_at: {
    nullExpr: `CASE WHEN (${ADDED_AT_CANONICAL_EXPR}) IS NULL THEN 1 ELSE 0 END`,
    valExpr: `COALESCE(${ADDED_AT_CANONICAL_EXPR}, '')`,
  },
  catalog_number: {
    nullExpr: "CASE WHEN mf.catalog_number IS NULL OR mf.catalog_number = '' THEN 1 ELSE 0 END",
    valExpr: "LOWER(COALESCE(mf.catalog_number, ''))",
  },
  filename: {
    nullExpr: "CASE WHEN mf.filename IS NULL OR mf.filename = '' THEN 1 ELSE 0 END",
    valExpr: "LOWER(COALESCE(mf.filename, ''))",
  },
}

const VALID_SORT_FIELDS = new Set<MediaSortField>([
  'media_date',
  'added_at',
  'catalog_number',
  'filename',
])

const VALID_SORT_ORDERS = new Set<MediaSortOrder>(['desc', 'asc'])

export function validateSortField(raw: unknown): MediaSortField {
  if (raw === undefined) return 'media_date'
  if (typeof raw !== 'string' || !VALID_SORT_FIELDS.has(raw as MediaSortField)) {
    throw new Error(
      `Invalid sortBy "${String(raw)}": expected one of media_date, added_at, catalog_number, filename`,
    )
  }
  return raw as MediaSortField
}

export function validateSortOrder(raw: unknown): MediaSortOrder {
  if (raw === undefined) return 'desc'
  if (typeof raw !== 'string' || !VALID_SORT_ORDERS.has(raw as MediaSortOrder)) {
    throw new Error(`Invalid sortOrder "${String(raw)}": expected "desc" or "asc"`)
  }
  return raw as MediaSortOrder
}

export function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`)
}

/**
 * Normalize a user-supplied catalog number query for exact or prefix matching (`B2`).
 * - Full catalog codes (e.g. `fc2 1476760`, `abp_909`) normalize via `extractCatalogNumber` (`FC2-PPV-1476760`, `ABP-909`).
 * - Partial prefixes (e.g. `abp`, `abp_`, `fc2-147`) fold case, normalize separators to `-`, and expand `FC2-<digits>` to `FC2-PPV-<digits>`.
 */
export function normalizeCatalogQuery(
  rawQuery: string,
  mode: CatalogMatchMode = 'exact',
): string {
  const trimmed = rawQuery.trim()
  if (!trimmed) return ''

  if (mode === 'exact') {
    const extracted = extractCatalogNumber(trimmed)
    if (extracted) return extracted
  }

  let normalized = trimmed
    .toUpperCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')

  // Normalize FC2-<digits> prefix or exact code to FC2-PPV-<digits>
  normalized = normalized.replace(/^FC2-(?!PPV-)(\d+)/, 'FC2-PPV-$1')
  if (/^FC2$/i.test(normalized) && mode === 'prefix') {
    return 'FC2-'
  }
  return normalized
}

const STRICT_ISO_DATE_RE = /^((?:19|20)\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

export function validateIsoDateBound(
  rawDate: string | undefined,
  fieldName: 'dateFrom' | 'dateTo',
): string | null {
  if (!rawDate || rawDate.trim().length === 0) return null
  const trimmed = rawDate.trim()
  if (!STRICT_ISO_DATE_RE.test(trimmed) || parseIsoYearMonth(trimmed) === null) {
    throw new Error(`Invalid ${fieldName} "${rawDate}": expected ISO YYYY-MM-DD format`)
  }
  return trimmed
}

export function encodeKeysetCursor(payload: KeysetCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function decodeKeysetCursor(
  cursor: string,
  expectedSort?: {
    readonly sortBy: MediaSortField
    readonly sortOrder: MediaSortOrder
  },
): KeysetCursorPayload {
  let payload: KeysetCursorPayload
  try {
    const raw = Buffer.from(cursor.trim(), 'base64url').toString('utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Malformed cursor object')
    }

    const hasNewFields =
      'sortBy' in parsed || 'sortOrder' in parsed || 'isNull' in parsed || 'v' in parsed

    if (hasNewFields) {
      const sortBy = parsed.sortBy
      const sortOrder = parsed.sortOrder
      const isNull = parsed.isNull
      const v = parsed.v
      const id = parsed.id
      if (
        typeof sortBy !== 'string' ||
        !VALID_SORT_FIELDS.has(sortBy as MediaSortField) ||
        typeof sortOrder !== 'string' ||
        !VALID_SORT_ORDERS.has(sortOrder as MediaSortOrder) ||
        (isNull !== 0 && isNull !== 1) ||
        typeof v !== 'string' ||
        (isNull === 1 ? v !== '' : v.length === 0) ||
        typeof id !== 'number' ||
        !Number.isInteger(id) ||
        id <= 0
      ) {
        throw new Error('Malformed cursor fields')
      }
      payload = {
        sortBy: sortBy as MediaSortField,
        sortOrder: sortOrder as MediaSortOrder,
        isNull,
        v,
        id,
      }
    } else {
      // Legacy cursor compatibility: `{ d, id }` corresponds strictly to `media_date desc`
      const d = parsed.d
      const id = parsed.id
      if (
        typeof d !== 'string' ||
        typeof id !== 'number' ||
        !Number.isInteger(id) ||
        id <= 0
      ) {
        throw new Error('Malformed legacy cursor fields')
      }
      payload = {
        sortBy: 'media_date',
        sortOrder: 'desc',
        isNull: d === '' ? 1 : 0,
        v: d,
        id,
      }
    }
  } catch {
    throw new Error(`Invalid pagination cursor: "${cursor}"`)
  }

  if (
    expectedSort &&
    (payload.sortBy !== expectedSort.sortBy || payload.sortOrder !== expectedSort.sortOrder)
  ) {
    throw new Error(
      `Invalid pagination cursor: cursor sort (${payload.sortBy} ${payload.sortOrder}) does not match requested sort (${expectedSort.sortBy} ${expectedSort.sortOrder})`,
    )
  }

  return payload
}

export function computeAsciiPrefixUpperBound(prefix: string): string | null {
  if (!prefix) return null
  const lastCode = prefix.charCodeAt(prefix.length - 1)
  if (lastCode >= 0xffff) return null
  return prefix.slice(0, -1) + String.fromCharCode(lastCode + 1)
}
