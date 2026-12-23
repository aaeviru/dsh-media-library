import { performance } from 'node:perf_hooks'
import type { DatabaseSync } from 'node:sqlite'
import { getTableColumns } from '../db/introspect.ts'
import {
  activeDescendantCteSql,
  buildTopGroupVisualContext,
  countActiveDescendants,
  expandActiveTagDescendants,
  loadActiveChildrenMap,
  MAX_INLINE_DESCENDANT_PARAMS,
  resolveTagTopGroupVisual,
} from '../db/tag-graph.ts'
import { extractCatalogNumber } from '../domain/catalog-codes.ts'
import { parsePositiveMediaId } from '../domain/normalize.ts'
import type {
  CatalogMatchMode,
  MediaDetailItem,
  MediaFileStatus,
  MediaSearchItem,
  MediaTagChip,
  SearchMediaInput,
  SearchMediaResult,
  TagKind,
} from '../types.ts'
import {
  computeAsciiPrefixUpperBound,
  decodeKeysetCursor,
  encodeKeysetCursor,
  escapeSqlLike,
  normalizeCatalogQuery,
  SORT_COLUMN_SPECS,
  validateIsoDateBound,
  validateSortField,
  validateSortOrder,
} from './cursor.ts'
import { resolveTagFilters } from './tag-search.ts'

function hydrateMediaTagsMap(
  db: DatabaseSync,
  mediaIds: readonly number[],
  hasArchivedAt: boolean = getTableColumns(db, 'tags').has('archived_at'),
): Map<number, MediaTagChip[]> {
  const result = new Map<number, MediaTagChip[]>()
  if (mediaIds.length === 0) return result

  const placeholders = mediaIds.map(() => '?').join(', ')
  const tagCols = getTableColumns(db, 'tags')
  const archivedSelect = hasArchivedAt ? 't.archived_at' : 'NULL AS archived_at'
  const kindSelect = tagCols.has('kind') ? 't.kind' : "'custom' AS kind"
  const rows = db
    .prepare(
      `SELECT mt.media_id, t.id, t.name, t.shorthand, ${archivedSelect}, ${kindSelect}
       FROM media_tags mt
       JOIN tags t ON t.id = mt.tag_id
       WHERE mt.media_id IN (${placeholders})
       ORDER BY t.normalized_name ASC, t.id ASC`,
    )
    .all(...mediaIds) as Array<{
    media_id: number
    id: number
    name: string
    shorthand: string | null
    archived_at: string | null
    kind: string
  }>

  const topGroupCtx = buildTopGroupVisualContext(db, hasArchivedAt)

  const activePageTagIds = [
    ...new Set(rows.filter(r => r.archived_at === null).map(r => Number(r.id))),
  ]
  const descendantCountByTagId = new Map<number, number>()
  if (activePageTagIds.length > 0) {
    let activeChildrenMap = topGroupCtx.activeChildrenMap
    if (!activeChildrenMap) {
      const tagPlaceholders = activePageTagIds.map(() => '?').join(', ')
      const hasAnyChild = db
        .prepare(`SELECT 1 AS x FROM tag_parents WHERE parent_tag_id IN (${tagPlaceholders}) LIMIT 1`)
        .get(...activePageTagIds)
      if (hasAnyChild) {
        activeChildrenMap = loadActiveChildrenMap(db, hasArchivedAt)
      }
    }
    if (activeChildrenMap) {
      for (const tid of activePageTagIds) {
        const cnt = countActiveDescendants(tid, activeChildrenMap)
        if (cnt > 0) descendantCountByTagId.set(tid, cnt)
      }
    }
  }

  for (const r of rows) {
    const mid = Number(r.media_id)
    const tid = Number(r.id)
    const kind = String(r.kind || 'custom') as TagKind
    const archived = r.archived_at !== null
    const list = result.get(mid) ?? []
    const activeDescendantCount = descendantCountByTagId.get(tid) ?? 0
    const visual = resolveTagTopGroupVisual(topGroupCtx, tid, kind, archived)
    list.push({
      id: tid,
      name: String(r.name),
      shorthand: r.shorthand ? String(r.shorthand) : null,
      kind,
      topGroupKey: visual.topGroupKey,
      topGroupColorSlot: visual.topGroupColorSlot,
      topGroupRank: visual.topGroupRank,
      topGroupNames: visual.topGroupNames,
      activeDescendantCount,
    })
    result.set(mid, list)
  }

  // Sort each media item's tags by top-level group priority, preserving SQL alphabetical tie-break.
  for (const list of result.values()) {
    list.sort((a, b) => {
      const ra = a.topGroupRank ?? Number.MAX_SAFE_INTEGER
      const rb = b.topGroupRank ?? Number.MAX_SAFE_INTEGER
      return ra - rb
    })
  }
  return result
}

/**
 * Execute a parameterized, keyset-paginated search over `media_files` (`B1`, `B2`, `B3`, `B5`).
 */
export function searchMediaInDatabase(
  db: DatabaseSync,
  input?: SearchMediaInput,
): SearchMediaResult {
  const startMs = performance.now()
  const limit = Math.min(Math.max(Number(input?.limit ?? 50), 1), 200)
  const catalogMatchMode: CatalogMatchMode = input?.catalogMatchMode === 'prefix' ? 'prefix' : 'exact'
  const sortBy = validateSortField(input?.sortBy)
  const sortOrder = validateSortOrder(input?.sortOrder)

  const dateFrom = validateIsoDateBound(input?.dateFrom, 'dateFrom')
  const dateTo = validateIsoDateBound(input?.dateTo, 'dateTo')
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new Error(`Invalid date range: dateFrom (${dateFrom}) must be <= dateTo (${dateTo})`)
  }

  const cursorPayload = input?.cursor?.trim()
    ? decodeKeysetCursor(input.cursor, { sortBy, sortOrder })
    : null

  const { resolvedTagIds, unresolvedTagQueries, ambiguousAliases } = resolveTagFilters(
    db,
    input?.tagIds,
    input?.tagNamesOrAliases,
  )

  // If the caller specified a tag name/alias that does not exist in the DB, AND semantics require 0 matches
  if (unresolvedTagQueries.length > 0) {
    return {
      items: [],
      nextCursor: null,
      totalMatching: 0,
      elapsedMs: Number((performance.now() - startMs).toFixed(2)),
      resolvedTagIds,
      unresolvedTagQueries,
      ambiguousAliases,
    }
  }

  const whereClauses: string[] = ['1 = 1']
  const baseParams: Array<string | number> = []

  // 1. Catalog number filter (`B2`)
  const rawCatalog = input?.catalogNumber?.trim() ?? ''
  if (rawCatalog.length > 0) {
    const normCatalog = normalizeCatalogQuery(rawCatalog, catalogMatchMode)
    if (catalogMatchMode === 'exact') {
      whereClauses.push('mf.catalog_number = ?')
      baseParams.push(normCatalog)
    } else {
      const upperBound = computeAsciiPrefixUpperBound(normCatalog)
      const likePat = `${escapeSqlLike(normCatalog)}%`
      if (upperBound) {
        whereClauses.push(
          "mf.catalog_number >= ? AND mf.catalog_number < ? AND mf.catalog_number LIKE ? ESCAPE '\\'",
        )
        baseParams.push(normCatalog, upperBound, likePat)
      } else {
        whereClauses.push("mf.catalog_number LIKE ? ESCAPE '\\'")
        baseParams.push(likePat)
      }
    }
  }

  // 2. Inclusive ISO date range (`B2`: unknown NULL dates are never fabricated and excluded when date filter is active)
  if (dateFrom) {
    whereClauses.push('mf.media_date IS NOT NULL AND mf.media_date >= ?')
    baseParams.push(dateFrom)
  }
  if (dateTo) {
    whereClauses.push('mf.media_date IS NOT NULL AND mf.media_date <= ?')
    baseParams.push(dateTo)
  }

  // 3. General text search across title, catalog_number, filename, relative_path
  const rawText = input?.text?.trim() ?? ''
  if (rawText.length > 0) {
    const tokens = rawText.split(/\s+/).filter(Boolean).slice(0, 6)
    for (const token of tokens) {
      const likeToken = `%${escapeSqlLike(token)}%`
      const maybeCatalog = extractCatalogNumber(token)
      if (maybeCatalog) {
        whereClauses.push(
          "(mf.catalog_number = ? OR COALESCE(mf.title, '') LIKE ? ESCAPE '\\' OR mf.filename LIKE ? ESCAPE '\\' OR mf.relative_path LIKE ? ESCAPE '\\')",
        )
        baseParams.push(maybeCatalog, likeToken, likeToken, likeToken)
      } else {
        whereClauses.push(
          "(COALESCE(mf.title, '') LIKE ? ESCAPE '\\' OR COALESCE(mf.catalog_number, '') LIKE ? ESCAPE '\\' OR mf.filename LIKE ? ESCAPE '\\' OR mf.relative_path LIKE ? ESCAPE '\\')",
        )
        baseParams.push(likeToken, likeToken, likeToken, likeToken)
      }
    }
  }

  // 4. Multi-tag AND filter with transitive active-descendant expansion (`B1`, `B5`)
  // Use uncorrelated tag-first subqueries (`mf.id IN (SELECT mt.media_id FROM media_tags ...)`)
  // so SQLite drives once from `idx_media_tags_tag_media (tag_id, media_id)` instead of
  // probing per media row across 100k+ rows on wide hierarchies.
  const hasArchivedAt = getTableColumns(db, 'tags').has('archived_at')
  for (const tagId of resolvedTagIds) {
    const closure = expandActiveTagDescendants(db, tagId, hasArchivedAt)
    if (closure.length === 1) {
      whereClauses.push(
        'mf.id IN (SELECT mt.media_id FROM media_tags mt WHERE mt.tag_id = ?)',
      )
      baseParams.push(closure[0]!)
    } else if (closure.length <= MAX_INLINE_DESCENDANT_PARAMS) {
      const placeholders = closure.map(() => '?').join(', ')
      whereClauses.push(
        `mf.id IN (SELECT mt.media_id FROM media_tags mt WHERE mt.tag_id IN (${placeholders}))`,
      )
      baseParams.push(...closure)
    } else {
      whereClauses.push(
        `mf.id IN (SELECT mt.media_id FROM media_tags mt WHERE mt.tag_id IN (${activeDescendantCteSql(hasArchivedAt)}))`,
      )
      baseParams.push(tagId)
    }
  }

  // 5. Untagged-only filter (Issue #66 B1): media with zero active tags
  if (input?.untaggedOnly === true) {
    if (hasArchivedAt) {
      whereClauses.push(
        'NOT EXISTS (SELECT 1 FROM media_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.media_id = mf.id AND t.archived_at IS NULL)',
      )
    } else {
      whereClauses.push('NOT EXISTS (SELECT 1 FROM media_tags mt WHERE mt.media_id = mf.id)')
    }
  }

  const baseWhereSql = whereClauses.join(' AND ')

  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM media_files mf WHERE ${baseWhereSql}`)
    .get(...baseParams) as { cnt: number }
  const totalMatching = Number(countRow.cnt)

  const sortSpec = SORT_COLUMN_SPECS[sortBy]
  const useDefaultDateDescFastPath = sortBy === 'media_date' && sortOrder === 'desc'
  const dirSql = sortOrder === 'asc' ? 'ASC' : 'DESC'
  const cmpOp = sortOrder === 'asc' ? '>' : '<'

  const pageWhereClauses = [...whereClauses]
  const pageParams = [...baseParams]
  if (cursorPayload) {
    if (useDefaultDateDescFastPath) {
      // Preserves O(log N) scan on idx_media_files_keyset_order (COALESCE(media_date, '') DESC, id DESC)
      pageWhereClauses.push(
        "(COALESCE(mf.media_date, '') < ? OR (COALESCE(mf.media_date, '') = ? AND mf.id < ?))",
      )
      pageParams.push(cursorPayload.v, cursorPayload.v, cursorPayload.id)
    } else if (cursorPayload.isNull === 1) {
      pageWhereClauses.push(`(${sortSpec.nullExpr} = 1 AND mf.id ${cmpOp} ?)`)
      pageParams.push(cursorPayload.id)
    } else {
      pageWhereClauses.push(
        `(${sortSpec.nullExpr} > 0 OR (${sortSpec.nullExpr} = 0 AND (${sortSpec.valExpr} ${cmpOp} ? OR (${sortSpec.valExpr} = ? AND mf.id ${cmpOp} ?))))`,
      )
      pageParams.push(cursorPayload.v, cursorPayload.v, cursorPayload.id)
    }
  }

  const orderBySql = useDefaultDateDescFastPath
    ? "COALESCE(mf.media_date, '') DESC, mf.id DESC"
    : `${sortSpec.nullExpr} ASC, ${sortSpec.valExpr} ${dirSql}, mf.id ${dirSql}`

  const pageWhereSql = pageWhereClauses.join(' AND ')
  const rawRows = db
    .prepare(
      `SELECT
         mf.id,
         mf.root_id,
         mf.relative_path,
         mf.filename,
         mf.extension,
         mf.title,
         mf.catalog_number,
         mf.media_date,
         mf.added_at,
         mf.status,
         mf.revision,
         ${sortSpec.nullExpr} AS __sort_is_null,
         ${sortSpec.valExpr} AS __sort_key
       FROM media_files mf
       WHERE ${pageWhereSql}
       ORDER BY ${orderBySql}
       LIMIT ?`,
    )
    .all(...pageParams, limit + 1) as Array<{
    id: number
    root_id: string
    relative_path: string
    filename: string
    extension: string
    title: string | null
    catalog_number: string | null
    media_date: string | null
    added_at: string | null
    status: MediaFileStatus
    revision: number
    __sort_is_null: number
    __sort_key: string
  }>

  const hasNextPage = rawRows.length > limit
  const pageRows = hasNextPage ? rawRows.slice(0, limit) : rawRows
  const mediaIds = pageRows.map(r => Number(r.id))
  const tagsByMediaId = hydrateMediaTagsMap(db, mediaIds, hasArchivedAt)

  const items: MediaSearchItem[] = pageRows.map(r => {
    const id = Number(r.id)
    return {
      mediaId: String(id),
      id,
      rootId: String(r.root_id),
      relativePath: String(r.relative_path),
      filename: String(r.filename),
      extension: String(r.extension),
      title: r.title !== null ? String(r.title) : null,
      catalogNumber: r.catalog_number !== null ? String(r.catalog_number) : null,
      mediaDate: r.media_date !== null ? String(r.media_date) : null,
      addedAt: r.added_at !== null ? String(r.added_at) : null,
      status: (r.status as MediaFileStatus) ?? 'indexed',
      revision: Number(r.revision),
      tags: tagsByMediaId.get(id) ?? [],
    }
  })

  let nextCursor: string | null = null
  if (hasNextPage && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1]!
    const isNull: 0 | 1 = Number(last.__sort_is_null) === 1 ? 1 : 0
    nextCursor = encodeKeysetCursor({
      sortBy,
      sortOrder,
      isNull,
      v: isNull === 1 ? '' : String(last.__sort_key),
      id: Number(last.id),
    })
  }

  return {
    items,
    nextCursor,
    totalMatching,
    elapsedMs: Number((performance.now() - startMs).toFixed(2)),
    resolvedTagIds,
    unresolvedTagQueries,
    ambiguousAliases,
  }
}

/**
 * Look up a single media item by numeric `mediaId` (`"123"`).
 */
export function getMediaDetailInDatabase(
  db: DatabaseSync,
  mediaId: string,
): MediaDetailItem | null {
  const numericId = parsePositiveMediaId(mediaId)
  if (numericId === null) {
    return null
  }

  const row = db
    .prepare(
      `SELECT
         mf.id,
         mf.root_id,
         mf.relative_path,
         mf.filename,
         mf.extension,
         mf.title,
         mf.catalog_number,
         mf.catalog_source,
         mf.media_date,
         mf.date_source,
         mf.added_at,
         mf.status,
         mf.revision
       FROM media_files mf
       WHERE mf.id = ?`,
    )
    .get(numericId) as
    | {
        id: number
        root_id: string
        relative_path: string
        filename: string
        extension: string
        title: string | null
        catalog_number: string | null
        catalog_source: string | null
        media_date: string | null
        date_source: string | null
        added_at: string | null
        status: MediaFileStatus
        revision: number
      }
    | undefined

  if (!row) return null

  const tagsMap = hydrateMediaTagsMap(db, [numericId])
  const textFieldRows = db
    .prepare(
      `SELECT field_name, field_value, is_multiline
       FROM media_text_fields
       WHERE media_id = ?
       ORDER BY position ASC, id ASC`,
    )
    .all(numericId) as Array<{
    field_name: string
    field_value: string
    is_multiline: number
  }>

  return {
    mediaId: String(numericId),
    id: numericId,
    rootId: String(row.root_id),
    relativePath: String(row.relative_path),
    filename: String(row.filename),
    extension: String(row.extension),
    title: row.title !== null ? String(row.title) : null,
    catalogNumber: row.catalog_number !== null ? String(row.catalog_number) : null,
    catalogSource: row.catalog_source !== null ? String(row.catalog_source) : null,
    mediaDate: row.media_date !== null ? String(row.media_date) : null,
    dateSource: row.date_source !== null ? String(row.date_source) : null,
    addedAt: row.added_at !== null ? String(row.added_at) : null,
    status: (row.status as MediaFileStatus) ?? 'indexed',
    revision: Number(row.revision),
    tags: tagsMap.get(numericId) ?? [],
    textFields: textFieldRows.map(tf => ({
      name: String(tf.field_name),
      value: String(tf.field_value),
      isMultiline: Boolean(tf.is_multiline),
    })),
  }
}
