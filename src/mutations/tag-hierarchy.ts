import type { DatabaseSync } from 'node:sqlite'
import { loadParentEdges, wouldFormCycle, type ParentEdge } from '../db/tag-graph.ts'
import type { TagMutationResult, TagParentInput } from '../types.ts'
import {
  abort,
  assertNotArchived,
  assertTagRevision,
  bumpTagRevision,
  requireTag,
  runMutation,
  type RunMutationOptions,
} from './transaction.ts'

export { loadParentEdges, wouldFormCycle, type ParentEdge }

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
 * Enforces child `expectedRevision` and rejects self-loops, missing/archived endpoints,
 * and missing edges.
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
      const parent = requireTag(env.db, input?.parentTagId)
      assertNotArchived(parent)
      if (child.id === parent.id) {
        abort('INVALID_INPUT', `Tag #${child.id} cannot reference itself as a parent`)
      }

      const res = env.db
        .prepare('DELETE FROM tag_parents WHERE tag_id = ? AND parent_tag_id = ?')
        .run(child.id, parent.id)
      if (Number(res.changes) === 0) {
        abort(
          'TAG_PARENT_NOT_FOUND',
          `Tag #${child.id} "${child.name}" does not have parent #${parent.id} "${parent.name}"`,
        )
      }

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
