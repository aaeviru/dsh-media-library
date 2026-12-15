import type { DatabaseSync } from 'node:sqlite'
import type {
  ReorderTopTagGroupsInput,
  ReorderTopTagGroupsResult,
  SetTagTopGroupInput,
  TagKind,
  TagMutationResult,
  TopTagGroup,
  UpdateTagKindInput,
} from '../types.ts'
import {
  abort,
  assertNotArchived,
  assertTagRevision,
  bumpTagRevision,
  requireTag,
  runMutation,
  type RunMutationOptions,
} from './transaction.ts'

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

export function hasTopTagGroupsTable(db: DatabaseSync): boolean {
  return Boolean(
    db.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'top_tag_groups'`).get(),
  )
}

function hasArchivedAtColumn(db: DatabaseSync): boolean {
  const cols = db.prepare(`PRAGMA table_info("tags")`).all() as Array<{ name: string }>
  return cols.some((c) => String(c.name) === 'archived_at')
}

function loadActiveChildren(db: DatabaseSync, hasArchivedAt: boolean): Map<number, number[]> {
  const map = new Map<number, number[]>()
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
    const pid = Number(row.parent_tag_id)
    const list = map.get(pid) ?? []
    list.push(Number(row.tag_id))
    map.set(pid, list)
  }
  return map
}

function collectClosure(rootId: number, activeChildren: Map<number, number[]>): Set<number> {
  const seen = new Set<number>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const childId of activeChildren.get(cur) ?? []) {
      if (!seen.has(childId)) {
        seen.add(childId)
        queue.push(childId)
      }
    }
  }
  return seen
}

/**
 * List ordered top-level tag display groups (structural kind groups + user-pinned category parent tags).
 * Gracefully degrades to the 2 built-in structural groups on pre-v9 databases.
 */
export function listTopTagGroups(db: DatabaseSync): TopTagGroup[] {
  const hasArchivedAt = hasArchivedAtColumn(db)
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

  if (!hasTopTagGroupsTable(db)) {
    return [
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
    ]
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

  let activeChildren: Map<number, number[]> | null = null
  let activeNormalIds: Set<number> | null = null
  if (activeCategoryRows.length > 0) {
    activeChildren = loadActiveChildren(db, hasArchivedAt)
    const normalRows = db
      .prepare(`SELECT id FROM tags WHERE kind NOT IN ('performer', 'seller', 'studio') AND ${activeFilter}`)
      .all() as Array<{ id: number }>
    activeNormalIds = new Set(normalRows.map((r) => Number(r.id)))
  }

  const result: TopTagGroup[] = []
  let position = 0
  for (const row of rows) {
    const key = String(row.group_key)
    if (key === 'kind:performer') {
      result.push({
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
      result.push({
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
      const closure = collectClosure(tagId, activeChildren!)
      let count = 0
      for (const id of closure) {
        if (activeNormalIds!.has(id)) count += 1
      }
      result.push({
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

  return result
}

/**
 * `B4`: update a single tag's `kind` with optimistic `expectedRevision` and `mutation_log` audit.
 * Moving a pinned normal tag into a structural kind (`performer`/`seller`/`studio`) unpins its
 * custom category row from `top_tag_groups`.
 */
export function updateTagKind(
  db: DatabaseSync,
  input: UpdateTagKindInput,
  options?: RunMutationOptions,
): TagMutationResult {
  return runMutation(
    db,
    'tag.update_kind',
    (env) => {
      if (typeof input?.kind !== 'string' || !VALID_TAG_KINDS.has(input.kind as TagKind)) {
        abort('INVALID_INPUT', `Invalid tag kind: ${String(input?.kind)}`)
      }
      const tag = requireTag(env.db, input?.tagId)
      assertTagRevision(tag, input?.expectedRevision)
      assertNotArchived(tag)

      const currentRow = env.db.prepare('SELECT kind FROM tags WHERE id = ?').get(tag.id) as { kind: string }
      const fromKind = String(currentRow.kind)
      const toKind = input.kind

      if (isStructuralTagKind(toKind)) {
        env.db.prepare('UPDATE tags SET kind = ?, is_category = 0 WHERE id = ?').run(toKind, tag.id)
        if (hasTopTagGroupsTable(env.db)) {
          env.db.prepare('DELETE FROM top_tag_groups WHERE tag_id = ?').run(tag.id)
        }
      } else {
        env.db.prepare('UPDATE tags SET kind = ? WHERE id = ?').run(toKind, tag.id)
      }

      const revision = bumpTagRevision(env, tag.id)
      return {
        payload: { tagId: tag.id, tagName: tag.name, fromKind, toKind, revision },
        result: { tagId: tag.id, revision },
      }
    },
    options,
  )
}

/**
 * Pin or unpin a normal tag as a top-level display category group (`tags.is_category` + `top_tag_groups`).
 */
export function setTagTopGroup(
  db: DatabaseSync,
  input: SetTagTopGroupInput,
  options?: RunMutationOptions,
): TagMutationResult {
  return runMutation(
    db,
    input?.pinned ? 'tag_top_group.pin' : 'tag_top_group.unpin',
    (env) => {
      if (typeof input?.pinned !== 'boolean') {
        abort('INVALID_INPUT', 'pinned must be a boolean')
      }
      if (!hasTopTagGroupsTable(env.db)) {
        abort('INVALID_INPUT', 'top_tag_groups requires schema v9 or newer')
      }
      const tag = requireTag(env.db, input?.tagId)
      assertTagRevision(tag, input?.expectedRevision)
      assertNotArchived(tag)

      const kindRow = env.db.prepare('SELECT kind FROM tags WHERE id = ?').get(tag.id) as { kind: string }
      const tagKind = String(kindRow.kind)
      const groupKey = `cat:${tag.id}`

      if (input.pinned) {
        if (isStructuralTagKind(tagKind)) {
          abort(
            'INVALID_INPUT',
            `Tag #${tag.id} "${tag.name}" has kind "${tagKind}" and already belongs to a structural top-level group`,
          )
        }
        env.db.prepare('UPDATE tags SET is_category = 1 WHERE id = ?').run(tag.id)
        const existing = env.db
          .prepare('SELECT group_key FROM top_tag_groups WHERE group_key = ?')
          .get(groupKey)
        if (!existing) {
          const slotCounts = [0, 0, 0, 0, 0]
          for (const row of env.db
            .prepare('SELECT color_slot FROM top_tag_groups WHERE tag_id IS NOT NULL')
            .all() as Array<{ color_slot: number }>) {
            const slot = Number(row.color_slot)
            if (slot >= 0 && slot < slotCounts.length) {
              slotCounts[slot] = slotCounts[slot]! + 1
            }
          }
          let colorSlot = 0
          for (let slot = 1; slot < slotCounts.length; slot++) {
            if (slotCounts[slot]! < slotCounts[colorSlot]!) {
              colorSlot = slot
            }
          }
          const maxRow = env.db
            .prepare('SELECT COALESCE(MAX(position), -1) AS max_pos FROM top_tag_groups')
            .get() as { max_pos: number }
          const nextPos = Number(maxRow.max_pos) + 1
          env.db
            .prepare(
              'INSERT INTO top_tag_groups (group_key, position, color_slot, tag_id) VALUES (?, ?, ?, ?)',
            )
            .run(groupKey, nextPos, colorSlot, tag.id)
        }
      } else {
        env.db.prepare('UPDATE tags SET is_category = 0 WHERE id = ?').run(tag.id)
        env.db.prepare('DELETE FROM top_tag_groups WHERE tag_id = ?').run(tag.id)
      }

      const revision = bumpTagRevision(env, tag.id)
      return {
        payload: { tagId: tag.id, tagName: tag.name, groupKey, pinned: input.pinned, revision },
        result: { tagId: tag.id, revision },
      }
    },
    options,
  )
}

/**
 * Atomically persist the display priority order of all active top-level tag groups.
 */
export function reorderTopTagGroups(
  db: DatabaseSync,
  input: ReorderTopTagGroupsInput,
  options?: RunMutationOptions,
): ReorderTopTagGroupsResult {
  return runMutation(
    db,
    'tag_top_group.reorder',
    (env) => {
      if (!hasTopTagGroupsTable(env.db)) {
        abort('INVALID_INPUT', 'top_tag_groups requires schema v9 or newer')
      }
      if (!Array.isArray(input?.groupKeys) || input.groupKeys.length === 0) {
        abort('INVALID_INPUT', 'groupKeys must be a non-empty array of group keys')
      }
      const uniqueKeys = new Set<string>()
      for (const key of input.groupKeys) {
        if (typeof key !== 'string' || key.trim().length === 0) {
          abort('INVALID_INPUT', 'Each groupKey must be a non-empty string')
        }
        if (uniqueKeys.has(key)) {
          abort('INVALID_INPUT', `Duplicate groupKey "${key}"`)
        }
        uniqueKeys.add(key)
      }

      // Prune any stale category pins whose tags were archived or moved to a structural kind.
      env.db.exec(`
        DELETE FROM top_tag_groups
        WHERE tag_id IS NOT NULL
          AND tag_id IN (
            SELECT id FROM tags
            WHERE archived_at IS NOT NULL OR kind IN ('performer', 'seller', 'studio')
          );
      `)

      const activeRows = env.db
        .prepare('SELECT group_key FROM top_tag_groups ORDER BY position ASC, group_key ASC')
        .all() as Array<{ group_key: string }>
      const activeKeys = new Set(activeRows.map((r) => String(r.group_key)))
      if (uniqueKeys.size !== activeKeys.size) {
        abort(
          'INVALID_INPUT',
          `groupKeys must include all ${activeKeys.size} active top-level groups exactly once`,
        )
      }
      for (const key of uniqueKeys) {
        if (!activeKeys.has(key)) {
          abort('INVALID_INPUT', `Unknown or inactive top-level groupKey "${key}"`)
        }
      }

      const updateStmt = env.db.prepare('UPDATE top_tag_groups SET position = ? WHERE group_key = ?')
      input.groupKeys.forEach((key, index) => {
        updateStmt.run(index, key)
      })

      const groups = listTopTagGroups(env.db)
      return {
        payload: { groupKeys: [...input.groupKeys] },
        result: { groups },
      }
    },
    options,
  )
}
