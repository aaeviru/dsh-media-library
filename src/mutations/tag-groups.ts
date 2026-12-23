import type { DatabaseSync } from 'node:sqlite'
import { hasTable } from '../db/introspect.ts'
import {
  isNormalTagKind,
  isStructuralTagKind,
  listTopTagGroups,
  VALID_TAG_KINDS,
} from '../db/tag-graph.ts'
import type {
  ReorderTopTagGroupsInput,
  ReorderTopTagGroupsResult,
  SetTagTopGroupInput,
  TagKind,
  TagMutationResult,
  UpdateTagKindInput,
} from '../types.ts'
import {
  abort,
  assertNotArchived,
  assertTagRevision,
  bumpTagRevision,
  requireTag,
  runMutation,
  unpinTopTagGroupIfPresent,
  type RunMutationOptions,
} from './transaction.ts'

export { isNormalTagKind, isStructuralTagKind, listTopTagGroups, VALID_TAG_KINDS }

export function hasTopTagGroupsTable(db: DatabaseSync): boolean {
  return hasTable(db, 'top_tag_groups')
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
        unpinTopTagGroupIfPresent(env.db, tag.id)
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
