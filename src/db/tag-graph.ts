import type { DatabaseSync } from 'node:sqlite'
import type { TagKind, TopTagGroup } from '../types.ts'
import { hasColumn, hasTable } from './introspect.ts'

export const VALID_TAG_KINDS: ReadonlySet<TagKind> = new Set<TagKind>([
  'builtin',
  'custom',
  'performer',
  'seller',
  'studio',
  'series',
])

export function isStructuralTagKind(kind: string): boolean {
  return kind === 'performer' || kind === 'seller' || kind === 'studio'
}

export function isNormalTagKind(kind: string): boolean {
  return !isStructuralTagKind(kind)
}

export interface ParentEdge {
  readonly tagId: number
  readonly parentId: number
}

/** Load all `tag_parents` edges (`child -> parent`). */
export function loadParentEdges(db: DatabaseSync): ParentEdge[] {
  const rows = db.prepare('SELECT tag_id, parent_tag_id FROM tag_parents').all() as Array<{
    tag_id: number
    parent_tag_id: number
  }>
  return rows.map((row) => ({
    tagId: Number(row.tag_id),
    parentId: Number(row.parent_tag_id),
  }))
}

/**
 * Shared DAG cycle check used by `mergeTags` and `addTagParent`.
 * Returns true iff `startNodeId` can reach itself along `tagId -> parentId` edges.
 */
export function wouldFormCycle(edges: readonly ParentEdge[], startNodeId: number): boolean {
  const parents = new Map<number, number[]>()
  for (const edge of edges) {
    if (edge.tagId === edge.parentId && edge.tagId === startNodeId) {
      return true
    }
    const list = parents.get(edge.tagId) ?? []
    list.push(edge.parentId)
    parents.set(edge.tagId, list)
  }

  const seen = new Set<number>()
  const stack = [...(parents.get(startNodeId) ?? [])]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (id === startNodeId) return true
    if (seen.has(id)) continue
    seen.add(id)
    stack.push(...(parents.get(id) ?? []))
  }
  return false
}

export type ActiveChildrenMap = ReadonlyMap<number, readonly number[]>

/**
 * Load active parent -> children adjacency lists from `tag_parents`.
 * When `hasArchivedAt` is true, edges touching archived endpoints are excluded.
 */
export function loadActiveChildrenMap(db: DatabaseSync, hasArchivedAt: boolean): Map<number, number[]> {
  const activeChildrenMap = new Map<number, number[]>()
  const rows = db
    .prepare(
      `SELECT tp.parent_tag_id, tp.tag_id
       FROM tag_parents tp
       JOIN tags p ON p.id = tp.parent_tag_id
       JOIN tags c ON c.id = tp.tag_id
       ${hasArchivedAt ? 'WHERE p.archived_at IS NULL AND c.archived_at IS NULL' : ''}`,
    )
    .all() as Array<{ parent_tag_id: number; tag_id: number }>

  for (const row of rows) {
    const parentId = Number(row.parent_tag_id)
    const list = activeChildrenMap.get(parentId) ?? []
    list.push(Number(row.tag_id))
    activeChildrenMap.set(parentId, list)
  }
  return activeChildrenMap
}

/**
 * Collect `rootId` plus all transitively reachable active descendants using O(V + E) BFS.
 */
export function collectTagClosure(rootId: number, activeChildrenMap: ActiveChildrenMap): Set<number> {
  const seen = new Set<number>([rootId])
  const queue: number[] = [rootId]
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!
    const children = activeChildrenMap.get(cur)
    if (!children) continue
    for (const childId of children) {
      if (!seen.has(childId)) {
        seen.add(childId)
        queue.push(childId)
      }
    }
  }
  return seen
}

/**
 * Count transitively reachable active descendants strictly below `rootId`.
 */
export function countActiveDescendants(rootId: number, activeChildrenMap: ActiveChildrenMap): number {
  const direct = activeChildrenMap.get(rootId)
  if (!direct || direct.length === 0) return 0
  return collectTagClosure(rootId, activeChildrenMap).size - 1
}

export const MAX_INLINE_DESCENDANT_PARAMS = 500

export function activeDescendantCteSql(hasArchivedAt: boolean): string {
  const activeGuard = hasArchivedAt
    ? 'WHERE t_parent.archived_at IS NULL AND t_child.archived_at IS NULL'
    : ''
  return `WITH RECURSIVE active_descendants(id) AS (
    SELECT ?
    UNION
    SELECT tp.tag_id
    FROM tag_parents tp
    JOIN active_descendants ad ON tp.parent_tag_id = ad.id
    JOIN tags t_parent ON t_parent.id = ad.id
    JOIN tags t_child ON t_child.id = tp.tag_id
    ${activeGuard}
  )
  SELECT id FROM active_descendants`
}

/**
 * Parameter-free recursive CTE returning all tag IDs covered by any active pinned normal category
 * in `top_tag_groups` (used as the `> MAX_INLINE_DESCENDANT_PARAMS` fallback for the `other` group).
 */
export function allPinnedCategoryDescendantsCteSql(hasArchivedAt: boolean): string {
  const rootActiveGuard = hasArchivedAt ? 'AND t.archived_at IS NULL' : ''
  const edgeActiveGuard = hasArchivedAt
    ? 'WHERE t_parent.archived_at IS NULL AND t_child.archived_at IS NULL'
    : ''
  return `WITH RECURSIVE pinned_category_descendants(id) AS (
    SELECT g.tag_id
    FROM top_tag_groups g
    JOIN tags t ON t.id = g.tag_id
    WHERE g.tag_id IS NOT NULL
      AND t.kind NOT IN ('performer', 'seller', 'studio')
      ${rootActiveGuard}
    UNION
    SELECT tp.tag_id
    FROM tag_parents tp
    JOIN pinned_category_descendants pd ON tp.parent_tag_id = pd.id
    JOIN tags t_parent ON t_parent.id = pd.id
    JOIN tags t_child ON t_child.id = tp.tag_id
    ${edgeActiveGuard}
  )
  SELECT id FROM pinned_category_descendants`
}

/**
 * Expand `rootTagId` to itself plus all transitively reachable active descendants (`B1`).
 * Traversal stops at archived intermediate nodes (`archived_at IS NULL`), while keeping
 * `rootTagId` itself so explicit searches on an archived tag still find its direct bindings.
 */
export function expandActiveTagDescendants(
  db: DatabaseSync,
  rootTagId: number,
  hasArchivedAt: boolean = hasColumn(db, 'tags', 'archived_at'),
): number[] {
  const rows = db.prepare(activeDescendantCteSql(hasArchivedAt)).all(rootTagId) as Array<{ id: number }>
  const ids = rows.map(r => Number(r.id))
  return ids.length > 0 ? ids : [rootTagId]
}

export interface TopGroupVisualContext {
  readonly groups: readonly TopTagGroup[]
  readonly categoryClosures: ReadonlyMap<string, ReadonlySet<number>>
  /** Populated when category pins existed (or preloaded was passed) so callers can reuse it without reloading `tag_parents`. */
  readonly activeChildrenMap: ActiveChildrenMap | null
}

/**
 * Load ordered top-level tag display groups AND their active category closures in a single pass,
 * loading `tag_parents` at most once. Gracefully degrades to the 2 built-in structural groups on pre-v9 databases.
 */
export function buildTopGroupVisualContext(
  db: DatabaseSync,
  hasArchivedAt: boolean = hasColumn(db, 'tags', 'archived_at'),
  preloadedActiveChildren?: ActiveChildrenMap,
): TopGroupVisualContext {
  const activeFilter = hasArchivedAt ? 'archived_at IS NULL' : '1 = 1'
  const performerCount = Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS c FROM tags WHERE kind = 'performer' AND ${activeFilter}`)
        .get() as { c: number }
    ).c,
  )
  const sellerStudioCount = Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS c FROM tags WHERE kind IN ('seller', 'studio') AND ${activeFilter}`)
        .get() as { c: number }
    ).c,
  )

  const categoryClosures = new Map<string, ReadonlySet<number>>()

  if (!hasTable(db, 'top_tag_groups')) {
    return {
      groups: [
        {
          groupKey: 'kind:performer',
          type: 'kind',
          position: 0,
          colorSlot: 0,
          kindGroup: 'performer',
          tagId: null,
          tagName: null,
          tagCount: performerCount,
        },
        {
          groupKey: 'kind:seller_studio',
          type: 'kind',
          position: 1,
          colorSlot: 0,
          kindGroup: 'seller_studio',
          tagId: null,
          tagName: null,
          tagCount: sellerStudioCount,
        },
      ],
      categoryClosures,
      activeChildrenMap: preloadedActiveChildren ?? null,
    }
  }

  const rows = db
    .prepare(
      `SELECT
         g.group_key,
         g.position,
         g.color_slot,
         g.tag_id,
         t.name AS tag_name,
         t.kind AS tag_kind,
         ${hasArchivedAt ? 't.archived_at' : 'NULL AS archived_at'}
       FROM top_tag_groups g
       LEFT JOIN tags t ON t.id = g.tag_id
       ORDER BY g.position ASC, g.group_key ASC`,
    )
    .all() as Array<{
    group_key: string
    position: number
    color_slot: number
    tag_id: number | null
    tag_name: string | null
    tag_kind: string | null
    archived_at: string | null
  }>

  const activeCategoryRows = rows.filter(
    (r) =>
      r.tag_id !== null &&
      r.tag_name !== null &&
      r.archived_at === null &&
      isNormalTagKind(String(r.tag_kind ?? 'custom')),
  )

  let activeChildrenMap: ActiveChildrenMap | null = preloadedActiveChildren ?? null
  let activeNormalIds: Set<number> | null = null
  if (activeCategoryRows.length > 0) {
    if (!activeChildrenMap) {
      activeChildrenMap = loadActiveChildrenMap(db, hasArchivedAt)
    }
    const normalRows = db
      .prepare(`SELECT id FROM tags WHERE kind NOT IN ('performer', 'seller', 'studio') AND ${activeFilter}`)
      .all() as Array<{ id: number }>
    activeNormalIds = new Set(normalRows.map((r) => Number(r.id)))
  }

  const groups: TopTagGroup[] = []
  let position = 0
  for (const row of rows) {
    const key = String(row.group_key)
    if (key === 'kind:performer') {
      groups.push({
        groupKey: key,
        type: 'kind',
        position: position++,
        colorSlot: 0,
        kindGroup: 'performer',
        tagId: null,
        tagName: null,
        tagCount: performerCount,
      })
      continue
    }
    if (key === 'kind:seller_studio') {
      groups.push({
        groupKey: key,
        type: 'kind',
        position: position++,
        colorSlot: 0,
        kindGroup: 'seller_studio',
        tagId: null,
        tagName: null,
        tagCount: sellerStudioCount,
      })
      continue
    }
    if (
      row.tag_id !== null &&
      row.tag_name !== null &&
      row.archived_at === null &&
      isNormalTagKind(String(row.tag_kind ?? 'custom'))
    ) {
      const tagId = Number(row.tag_id)
      const closure = collectTagClosure(tagId, activeChildrenMap!)
      categoryClosures.set(key, closure)
      let count = 0
      for (const id of closure) {
        if (activeNormalIds!.has(id)) count += 1
      }
      groups.push({
        groupKey: key,
        type: 'category',
        position: position++,
        colorSlot: Number(row.color_slot) % 5,
        kindGroup: null,
        tagId,
        tagName: String(row.tag_name),
        tagCount: count,
      })
    }
  }

  return { groups, categoryClosures, activeChildrenMap }
}

/**
 * List ordered top-level tag display groups (structural kind groups + user-pinned category parent tags).
 */
export function listTopTagGroups(db: DatabaseSync): TopTagGroup[] {
  return [...buildTopGroupVisualContext(db).groups]
}

export function resolveTagTopGroupVisual(
  ctx: TopGroupVisualContext,
  tagId: number,
  kind: TagKind,
  archived: boolean,
): {
  readonly topGroupKey: string | null
  readonly topGroupColorSlot: number | null
  readonly topGroupRank: number | null
  readonly topGroupNames: readonly string[]
} {
  const matchedCatNames: string[] = []
  let primaryKey: string | null = null
  let primarySlot: number | null = null
  let primaryRank: number | null = null

  for (let i = 0; i < ctx.groups.length; i += 1) {
    const g = ctx.groups[i]!
    if (g.type === 'kind' && g.kindGroup === 'performer' && kind === 'performer') {
      if (primaryKey === null) {
        primaryKey = g.groupKey
        primarySlot = null
        primaryRank = i
      }
      continue
    }
    if (
      g.type === 'kind' &&
      g.kindGroup === 'seller_studio' &&
      (kind === 'seller' || kind === 'studio')
    ) {
      if (primaryKey === null) {
        primaryKey = g.groupKey
        primarySlot = null
        primaryRank = i
      }
      continue
    }
    if (g.type === 'category' && !archived && isNormalTagKind(kind)) {
      const closure = ctx.categoryClosures.get(g.groupKey)
      if (closure?.has(tagId)) {
        if (g.tagName) matchedCatNames.push(g.tagName)
        if (primaryKey === null) {
          primaryKey = g.groupKey
          primarySlot = g.colorSlot
          primaryRank = i
        }
      }
    }
  }

  return {
    topGroupKey: primaryKey,
    topGroupColorSlot: primarySlot,
    topGroupRank: primaryRank,
    topGroupNames: matchedCatNames,
  }
}
