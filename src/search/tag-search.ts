import type { DatabaseSync } from 'node:sqlite'
import { getTableColumns } from '../db/introspect.ts'
import {
  activeDescendantCteSql,
  allPinnedCategoryDescendantsCteSql,
  buildTopGroupVisualContext,
  countActiveDescendants,
  expandActiveTagDescendants,
  loadActiveChildrenMap,
  MAX_INLINE_DESCENDANT_PARAMS,
  resolveTagTopGroupVisual,
  type ActiveChildrenMap,
} from '../db/tag-graph.ts'
import { normalizeTagName as normalizeLookupKey } from '../domain/normalize.ts'
import type {
  AmbiguousAliasWarning,
  ListTagsInput,
  ListTagsResult,
  TagKind,
  TagRelationRef,
  TagSummary,
} from '../types.ts'
import { escapeSqlLike } from './cursor.ts'

function hydrateTagHierarchyForSummaries(
  db: DatabaseSync,
  tagIds: readonly number[],
  hasArchivedAt: boolean,
  preloadedActiveChildren: ActiveChildrenMap | null,
): {
  readonly parentsByTagId: Map<number, TagRelationRef[]>
  readonly childrenByTagId: Map<number, TagRelationRef[]>
  readonly activeChildrenMap: ActiveChildrenMap
} {
  const parentsByTagId = new Map<number, TagRelationRef[]>()
  const childrenByTagId = new Map<number, TagRelationRef[]>()
  const emptyChildren: ActiveChildrenMap = new Map()
  if (tagIds.length === 0) {
    return { parentsByTagId, childrenByTagId, activeChildrenMap: emptyChildren }
  }

  const placeholders = tagIds.map(() => '?').join(', ')
  const archivedCol = (alias: string) => (hasArchivedAt ? `${alias}.archived_at` : 'NULL AS archived_at')

  const parentRows = db
    .prepare(
      `SELECT tp.tag_id AS owner_id, p.id, p.name, ${archivedCol('p')}
       FROM tag_parents tp
       JOIN tags p ON p.id = tp.parent_tag_id
       WHERE tp.tag_id IN (${placeholders})
       ORDER BY p.normalized_name ASC, p.id ASC`,
    )
    .all(...tagIds) as Array<{ owner_id: number; id: number; name: string; archived_at: string | null }>

  for (const row of parentRows) {
    const ownerId = Number(row.owner_id)
    const list = parentsByTagId.get(ownerId) ?? []
    list.push({
      id: Number(row.id),
      name: String(row.name),
      archived: row.archived_at !== null,
    })
    parentsByTagId.set(ownerId, list)
  }

  const childRows = db
    .prepare(
      `SELECT tp.parent_tag_id AS owner_id, c.id, c.name, ${archivedCol('c')}
       FROM tag_parents tp
       JOIN tags c ON c.id = tp.tag_id
       WHERE tp.parent_tag_id IN (${placeholders})
       ORDER BY c.normalized_name ASC, c.id ASC`,
    )
    .all(...tagIds) as Array<{ owner_id: number; id: number; name: string; archived_at: string | null }>

  for (const row of childRows) {
    const ownerId = Number(row.owner_id)
    const list = childrenByTagId.get(ownerId) ?? []
    list.push({
      id: Number(row.id),
      name: String(row.name),
      archived: row.archived_at !== null,
    })
    childrenByTagId.set(ownerId, list)
  }

  // Reuse already-loaded active children from TopGroupVisualContext when available; only hit SQLite once if needed.
  const resolvedActiveChildrenMap =
    childRows.length > 0
      ? (preloadedActiveChildren ?? loadActiveChildrenMap(db, hasArchivedAt))
      : emptyChildren

  return { parentsByTagId, childrenByTagId, activeChildrenMap: resolvedActiveChildrenMap }
}

/**
 * List tags and their aliases, supporting search by tag name, shorthand, alias, kind group, or top-level group (`B1`, `B2`).
 */
export function listTagsInDatabase(
  db: DatabaseSync,
  input?: ListTagsInput,
): ListTagsResult {
  const limit = Math.min(Math.max(Number(input?.limit ?? 100), 1), 500)
  const rawQuery = input?.query?.trim() ?? ''
  const normQuery = normalizeLookupKey(rawQuery)
  const explicitTagIds =
    input?.tagIds !== undefined
      ? [...new Set(input.tagIds.map(Number).filter((id) => Number.isInteger(id) && id >= 0))].slice(0, 500)
      : null
  if (explicitTagIds !== null && explicitTagIds.length === 0) {
    return { tags: [], ambiguousAliases: [] }
  }
  const tagCols = getTableColumns(db, 'tags')
  const hasArchivedAt = tagCols.has('archived_at')
  const hasMergedIntoId = tagCols.has('merged_into_id')
  const hasKind = tagCols.has('kind')
  const hasIsCategory = tagCols.has('is_category')
  // Archived tags stay readable (existing associations, search) but are not offered by default (B5).
  const archivedFilter = hasArchivedAt && !input?.includeArchived ? 't.archived_at IS NULL' : ''
  const archivedSelect = hasArchivedAt ? 't.archived_at' : 'NULL AS archived_at'
  const mergedSelect = hasMergedIntoId ? 't.merged_into_id' : 'NULL AS merged_into_id'
  const kindSelect = hasKind ? 't.kind' : "'custom' AS kind"
  const isCategorySelect = hasIsCategory ? 't.is_category' : '0 AS is_category'
  const explicitIdFilter =
    explicitTagIds !== null ? `t.id IN (${explicitTagIds.map(() => '?').join(', ')})` : ''
  const explicitIdParams = explicitTagIds ?? []

  const topGroupCtx = buildTopGroupVisualContext(db, hasArchivedAt)
  const extraGroupClauses: string[] = []
  const extraGroupParams: Array<string | number> = []

  const topGroupKey = input?.topGroupKey?.trim() ?? ''
  const kindGroup = input?.kindGroup ?? 'all'
  if (hasKind) {
    if (topGroupKey === 'kind:performer' || (topGroupKey === '' && kindGroup === 'performer')) {
      extraGroupClauses.push("t.kind = 'performer'")
    } else if (
      topGroupKey === 'kind:seller_studio' ||
      (topGroupKey === '' && kindGroup === 'seller_studio')
    ) {
      extraGroupClauses.push("t.kind IN ('seller', 'studio')")
    } else if (topGroupKey === '' && kindGroup === 'normal') {
      extraGroupClauses.push("t.kind NOT IN ('performer', 'seller', 'studio')")
    } else if (topGroupKey.startsWith('cat:')) {
      const rootId = Number(topGroupKey.slice(4))
      if (!Number.isInteger(rootId) || rootId <= 0) {
        return { tags: [], ambiguousAliases: [] }
      }
      const closure = topGroupCtx.categoryClosures.get(topGroupKey)
        ? [...topGroupCtx.categoryClosures.get(topGroupKey)!]
        : expandActiveTagDescendants(db, rootId, hasArchivedAt)
      extraGroupClauses.push("t.kind NOT IN ('performer', 'seller', 'studio')")
      if (closure.length === 0) {
        return { tags: [], ambiguousAliases: [] }
      }
      if (closure.length <= MAX_INLINE_DESCENDANT_PARAMS) {
        extraGroupClauses.push(`t.id IN (${closure.map(() => '?').join(', ')})`)
        extraGroupParams.push(...closure)
      } else {
        extraGroupClauses.push(`t.id IN (${activeDescendantCteSql(hasArchivedAt)})`)
        extraGroupParams.push(rootId)
      }
    } else if (topGroupKey === 'other') {
      extraGroupClauses.push("t.kind NOT IN ('performer', 'seller', 'studio')")
      const coveredIds = new Set<number>()
      for (const closure of topGroupCtx.categoryClosures.values()) {
        for (const id of closure) coveredIds.add(id)
      }
      if (coveredIds.size > 0) {
        if (coveredIds.size <= MAX_INLINE_DESCENDANT_PARAMS) {
          const coveredArr = [...coveredIds]
          extraGroupClauses.push(`t.id NOT IN (${coveredArr.map(() => '?').join(', ')})`)
          extraGroupParams.push(...coveredArr)
        } else {
          extraGroupClauses.push(`t.id NOT IN (${allPinnedCategoryDescendantsCteSql(hasArchivedAt)})`)
        }
      }
    }
  }

  let tagRows: Array<{
    id: number
    name: string
    normalized_name: string
    shorthand: string | null
    media_count: number
    exact_match: number
    revision: number
    archived_at: string | null
    merged_into_id: number | null
    kind: string
    is_category: number
  }>

  if (!normQuery) {
    const whereParts = [archivedFilter, explicitIdFilter, ...extraGroupClauses].filter(Boolean)
    tagRows = db
      .prepare(
        `SELECT
           t.id,
           t.name,
           t.normalized_name,
           t.shorthand,
           (SELECT COUNT(*) FROM media_tags mt WHERE mt.tag_id = t.id) AS media_count,
           0 AS exact_match,
           t.revision,
           ${archivedSelect},
           ${mergedSelect},
           ${kindSelect},
           ${isCategorySelect}
         FROM tags t
         ${whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''}
         ORDER BY media_count DESC, t.normalized_name ASC, t.id ASC
         LIMIT ?`,
      )
      .all(...explicitIdParams, ...extraGroupParams, limit) as typeof tagRows
  } else {
    const likePattern = `%${escapeSqlLike(normQuery)}%`
    const extraWhereSql = [archivedFilter, explicitIdFilter, ...extraGroupClauses]
      .filter(Boolean)
      .map((c) => `AND ${c}`)
      .join(' ')
    tagRows = db
      .prepare(
        `SELECT
           t.id,
           t.name,
           t.normalized_name,
           t.shorthand,
           (SELECT COUNT(*) FROM media_tags mt WHERE mt.tag_id = t.id) AS media_count,
           CASE
             WHEN t.normalized_name = ? THEN 2
             WHEN LOWER(COALESCE(t.shorthand, '')) = ? THEN 2
             WHEN EXISTS (
               SELECT 1 FROM tag_aliases ta
               WHERE ta.tag_id = t.id AND ta.normalized_alias = ?
             ) THEN 2
             ELSE 1
           END AS exact_match,
           t.revision,
           ${archivedSelect},
           ${mergedSelect},
           ${kindSelect},
           ${isCategorySelect}
         FROM tags t
         WHERE (t.normalized_name LIKE ? ESCAPE '\\'
            OR LOWER(COALESCE(t.shorthand, '')) LIKE ? ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM tag_aliases ta
              WHERE ta.tag_id = t.id AND ta.normalized_alias LIKE ? ESCAPE '\\'
            ))
            ${extraWhereSql}
         ORDER BY exact_match DESC, media_count DESC, t.normalized_name ASC, t.id ASC
         LIMIT ?`,
      )
      .all(
        normQuery,
        normQuery,
        normQuery,
        likePattern,
        likePattern,
        likePattern,
        ...explicitIdParams,
        ...extraGroupParams,
        limit,
      ) as typeof tagRows
  }

  const aliasesByTagId = new Map<number, string[]>()
  if (tagRows.length > 0) {
    const placeholders = tagRows.map(() => '?').join(', ')
    const aliasRows = db
      .prepare(
        `SELECT tag_id, alias
         FROM tag_aliases
         WHERE tag_id IN (${placeholders})
         ORDER BY normalized_alias ASC, id ASC`,
      )
      .all(...tagRows.map(r => Number(r.id))) as Array<{ tag_id: number; alias: string }>

    for (const ar of aliasRows) {
      const tid = Number(ar.tag_id)
      const list = aliasesByTagId.get(tid) ?? []
      list.push(String(ar.alias))
      aliasesByTagId.set(tid, list)
    }
  }

  // Detect any ambiguous aliases shared across multiple tags
  const sharedAliasRows = db
    .prepare(
      `SELECT ta.normalized_alias, t.id AS tag_id, t.name AS tag_name
       FROM tag_aliases ta
       JOIN tags t ON t.id = ta.tag_id
       WHERE ta.normalized_alias IN (
         SELECT normalized_alias
         FROM tag_aliases
         GROUP BY normalized_alias
         HAVING COUNT(DISTINCT tag_id) > 1
       )
       ORDER BY ta.normalized_alias ASC, t.id ASC`,
    )
    .all() as Array<{ normalized_alias: string; tag_id: number; tag_name: string }>

  const sharedMap = new Map<string, Array<{ id: number; name: string }>>()
  for (const row of sharedAliasRows) {
    const key = String(row.normalized_alias)
    if (normQuery && !key.includes(normQuery)) continue
    const list = sharedMap.get(key) ?? []
    list.push({ id: Number(row.tag_id), name: String(row.tag_name) })
    sharedMap.set(key, list)
  }

  const ambiguousAliases: AmbiguousAliasWarning[] = [...sharedMap.entries()].map(
    ([normalizedAlias, matchingTags]) => ({
      normalizedAlias,
      matchingTags,
    }),
  )

  const returnedTagIds = tagRows.map(r => Number(r.id))
  const { parentsByTagId, childrenByTagId, activeChildrenMap } = hydrateTagHierarchyForSummaries(
    db,
    returnedTagIds,
    hasArchivedAt,
    topGroupCtx.activeChildrenMap,
  )

  const tags: TagSummary[] = tagRows.map(r => {
    const id = Number(r.id)
    const archived = r.archived_at !== null
    const kind = String(r.kind || 'custom') as TagKind
    const parents = parentsByTagId.get(id) ?? []
    const children = childrenByTagId.get(id) ?? []
    const visual = resolveTagTopGroupVisual(topGroupCtx, id, kind, archived)
    return {
      id,
      name: String(r.name),
      normalizedName: String(r.normalized_name),
      shorthand: r.shorthand ? String(r.shorthand) : null,
      aliases: aliasesByTagId.get(id) ?? [],
      mediaCount: Number(r.media_count),
      revision: Number(r.revision),
      archived,
      mergedIntoId: r.merged_into_id !== null ? Number(r.merged_into_id) : null,
      kind,
      isCategory: Number(r.is_category) === 1,
      topGroupKey: visual.topGroupKey,
      topGroupColorSlot: visual.topGroupColorSlot,
      topGroupRank: visual.topGroupRank,
      topGroupNames: visual.topGroupNames,
      parentIds: parents.map(p => p.id),
      childIds: children.map(c => c.id),
      parents,
      children,
      activeDescendantCount: archived ? 0 : countActiveDescendants(id, activeChildrenMap),
    }
  })

  return {
    tags,
    ambiguousAliases,
  }
}

/**
 * Resolve tag names or aliases to canonical `tag_id`s (`B1`).
 * Ensures searching by a tag's name or by its alias resolves to the exact same `tag_id`.
 */
export function resolveTagFilters(
  db: DatabaseSync,
  explicitTagIds?: readonly number[],
  tagNamesOrAliases?: readonly string[],
): {
  readonly resolvedTagIds: readonly number[]
  readonly unresolvedTagQueries: readonly string[]
  readonly ambiguousAliases: readonly AmbiguousAliasWarning[]
} {
  const resolvedSet = new Set<number>()
  const unresolvedTagQueries: string[] = []
  const ambiguousMap = new Map<string, ReadonlyArray<{ readonly id: number; readonly name: string }>>()

  if (explicitTagIds) {
    for (const rawId of explicitTagIds) {
      const id = Number(rawId)
      if (Number.isInteger(id) && id >= 0) {
        resolvedSet.add(id)
      }
    }
  }

  if (tagNamesOrAliases && tagNamesOrAliases.length > 0) {
    const byNameStmt = db.prepare(
      'SELECT id, name FROM tags WHERE normalized_name = ? OR LOWER(COALESCE(shorthand, \'\')) = ? ORDER BY id ASC',
    )
    const byAliasStmt = db.prepare(
      `SELECT t.id, t.name
       FROM tag_aliases ta
       JOIN tags t ON t.id = ta.tag_id
       WHERE ta.normalized_alias = ?
       ORDER BY t.id ASC`,
    )

    for (const rawToken of tagNamesOrAliases) {
      const norm = normalizeLookupKey(rawToken)
      if (!norm) continue

      const nameMatches = byNameStmt.all(norm, norm) as Array<{ id: number; name: string }>
      const aliasMatches = byAliasStmt.all(norm) as Array<{ id: number; name: string }>

      const combinedMap = new Map<number, string>()
      for (const m of nameMatches) {
        combinedMap.set(Number(m.id), String(m.name))
      }
      for (const m of aliasMatches) {
        combinedMap.set(Number(m.id), String(m.name))
      }

      if (combinedMap.size === 0) {
        unresolvedTagQueries.push(rawToken.trim())
        continue
      }

      const matchingTags = [...combinedMap.entries()].map(([id, name]) => ({ id, name }))
      if (matchingTags.length > 1) {
        ambiguousMap.set(norm, matchingTags)
      }
      // Pick canonical primary tag ID (first in deterministic order)
      resolvedSet.add(matchingTags[0]!.id)
    }
  }

  return {
    resolvedTagIds: [...resolvedSet],
    unresolvedTagQueries,
    ambiguousAliases: [...ambiguousMap.entries()].map(([normalizedAlias, matchingTags]) => ({
      normalizedAlias,
      matchingTags,
    })),
  }
}
