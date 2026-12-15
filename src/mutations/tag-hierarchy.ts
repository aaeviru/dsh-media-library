import type { DatabaseSync } from 'node:sqlite'
import type { TagMutationResult, TagParentInput } from '../types.ts'
import {
  abort,
  assertNotArchived,
  assertTagRevision,
  bumpTagRevision,
  isPositiveInteger,
  requireTag,
  runMutation,
  type RunMutationOptions,
} from './transaction.ts'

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

/**
 * `B2`: attach `parentTagId` as a direct parent of `tagId` inside a single write transaction.
 * Enforces child `expectedRevision`, rejects self-loops, archived endpoints, duplicate edges,
 * and any edge that would form a cycle in `tag_parents`.
 */
export function addTagParent(
  db: DatabaseSync,
  input: TagParentInput,
  options?: RunMutationOptions,
): TagMutationResult {
  return runMutation(
    db,
    'tag_parent.add',
    (env) => {
      const child = requireTag(env.db, input?.tagId)
      assertTagRevision(child, input?.expectedRevision)
      assertNotArchived(child)
      const parent = requireTag(env.db, input?.parentTagId)
      assertNotArchived(parent)
      if (child.id === parent.id) {
        abort('INVALID_INPUT', `Tag #${child.id} "${child.name}" cannot be its own parent`)
      }

      const duplicate = env.db
        .prepare('SELECT 1 AS x FROM tag_parents WHERE tag_id = ? AND parent_tag_id = ?')
        .get(child.id, parent.id)
      if (duplicate) {
        abort(
          'TAG_PARENT_CONFLICT',
          `Tag #${parent.id} "${parent.name}" is already a direct parent of #${child.id} "${child.name}"`,
        )
      }

      const existingEdges = loadParentEdges(env.db)
      if (wouldFormCycle([...existingEdges, { tagId: child.id, parentId: parent.id }], child.id)) {
        abort(
          'TAG_PARENT_CYCLE',
          `Adding parent #${parent.id} "${parent.name}" to #${child.id} "${child.name}" would create a cycle`,
        )
      }

      env.db
        .prepare('INSERT INTO tag_parents (tag_id, parent_tag_id) VALUES (?, ?)')
        .run(child.id, parent.id)
      const revision = bumpTagRevision(env, child.id)
      return {
        payload: {
          tagId: child.id,
          tagName: child.name,
          parentTagId: parent.id,
          parentTagName: parent.name,
          revision,
        },
        result: { tagId: child.id, revision },
      }
    },
    options,
  )
}

/**
 * `B2`: remove direct parent edge `(tagId, parentTagId)` inside a single write transaction.
 * Enforces child `expectedRevision` and rejects archived child tags; allows detaching an
 * archived parent so active children are never stranded.
 */
export function removeTagParent(
  db: DatabaseSync,
  input: TagParentInput,
  options?: RunMutationOptions,
): TagMutationResult {
  return runMutation(
    db,
    'tag_parent.remove',
    (env) => {
      const child = requireTag(env.db, input?.tagId)
      assertTagRevision(child, input?.expectedRevision)
      assertNotArchived(child)
      if (!isPositiveInteger(input?.parentTagId)) {
        abort('INVALID_INPUT', `Invalid parentTagId: ${String(input?.parentTagId)}`)
      }
      if (child.id === input.parentTagId) {
        abort('INVALID_INPUT', `Tag #${child.id} cannot reference itself as a parent`)
      }

      const res = env.db
        .prepare('DELETE FROM tag_parents WHERE tag_id = ? AND parent_tag_id = ?')
        .run(child.id, input.parentTagId)
      if (Number(res.changes) === 0) {
        abort(
          'TAG_PARENT_NOT_FOUND',
          `Tag #${child.id} "${child.name}" does not have parent #${input.parentTagId}`,
        )
      }

      const revision = bumpTagRevision(env, child.id)
      return {
        payload: {
          tagId: child.id,
          tagName: child.name,
          parentTagId: input.parentTagId,
          revision,
        },
        result: { tagId: child.id, revision },
      }
    },
    options,
  )
}
