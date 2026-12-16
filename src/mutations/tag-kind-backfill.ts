import type { DatabaseSync } from 'node:sqlite'
import { expandActiveTagDescendants } from '../search/search-repository.ts'
import type {
  ApplyBulkTagKindBackfillInput,
  ApplyBulkTagKindBackfillResult,
  BulkTagKindBackfillChangeItem,
  BulkTagKindBackfillPreviewResult,
  BulkTagKindBackfillPreviewSuccess,
  BulkTagKindBackfillSource,
  BulkTagKindBackfillTargetKind,
  PreviewBulkTagKindBackfillInput,
  TagKind,
} from '../types.ts'
import { hasTopTagGroupsTable, VALID_TAG_KINDS } from './tag-groups.ts'
import {
  abort,
  assertNotArchived,
  bumpTagRevision,
  isPositiveInteger,
  requireTag,
  runMutation,
  toMutationError,
  type RunMutationOptions,
} from './transaction.ts'

const BULK_TARGET_KINDS: ReadonlySet<BulkTagKindBackfillTargetKind> = new Set([
  'performer',
  'seller',
  'studio',
])

const QUERY_CHUNK_SIZE = 500

function hasTable(db: DatabaseSync, tableName: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`).get(tableName),
  )
}

function hasArchivedAtColumn(db: DatabaseSync): boolean {
  const cols = db.prepare(`PRAGMA table_info("tags")`).all() as Array<{ name: string }>
  return cols.some((c) => String(c.name) === 'archived_at')
}

interface RawCandidateTagRow {
  readonly id: number
  readonly name: string
  readonly kind: string
  readonly revision: number
  readonly archived_at: string | null
}

function loadTagRowsByIds(
  db: DatabaseSync,
  ids: readonly number[],
  hasArchivedAt: boolean,
): RawCandidateTagRow[] {
  if (ids.length === 0) return []
  const rows: RawCandidateTagRow[] = []
  const archivedCol = hasArchivedAt ? 'archived_at' : 'NULL AS archived_at'
  for (let i = 0; i < ids.length; i += QUERY_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + QUERY_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const part = db
      .prepare(`SELECT id, name, kind, revision, ${archivedCol} FROM tags WHERE id IN (${placeholders})`)
      .all(...chunk) as unknown as RawCandidateTagRow[]
    rows.push(...part)
  }
  return rows
}

function countArchivedDirectChildrenOfSubtree(
  db: DatabaseSync,
  activeSubtreeIds: readonly number[],
  hasArchivedAt: boolean,
): number {
  if (!hasArchivedAt || activeSubtreeIds.length === 0) return 0
  const archivedIds = new Set<number>()
  for (let i = 0; i < activeSubtreeIds.length; i += QUERY_CHUNK_SIZE) {
    const chunk = activeSubtreeIds.slice(i, i + QUERY_CHUNK_SIZE)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `SELECT DISTINCT tp.tag_id
         FROM tag_parents tp
         JOIN tags c ON c.id = tp.tag_id
         WHERE tp.parent_tag_id IN (${placeholders})
           AND c.archived_at IS NOT NULL`,
      )
      .all(...chunk) as Array<{ tag_id: number }>
    for (const row of rows) {
      archivedIds.add(Number(row.tag_id))
    }
  }
  return archivedIds.size
}

function normalizeAndValidateSourceInput(input: PreviewBulkTagKindBackfillInput): {
  readonly source: BulkTagKindBackfillSource
  readonly targetKind: BulkTagKindBackfillTargetKind
  readonly includeNonCustom: boolean
} {
  const source = input?.source
  if (source !== 'performer_aliases' && source !== 'parent_descendants') {
    abort('INVALID_INPUT', `Unsupported bulk kind backfill source: ${String(source)}`)
  }

  let targetKind: BulkTagKindBackfillTargetKind
  if (source === 'performer_aliases') {
    if (input.targetKind !== undefined && input.targetKind !== 'performer') {
      abort('INVALID_INPUT', 'performer_aliases backfill only supports targetKind "performer"')
    }
    targetKind = 'performer'
  } else {
    if (
      typeof input.targetKind !== 'string' ||
      !BULK_TARGET_KINDS.has(input.targetKind as BulkTagKindBackfillTargetKind)
    ) {
      abort(
        'INVALID_INPUT',
        `parent_descendants backfill requires targetKind in performer|seller|studio, got: ${String(input.targetKind)}`,
      )
    }
    targetKind = input.targetKind
  }

  return {
    source,
    targetKind,
    includeNonCustom: Boolean(input.includeNonCustom),
  }
}

interface ComputedBackfillPlan {
  readonly preview: BulkTagKindBackfillPreviewSuccess
  readonly candidateKindById: Map<number, TagKind>
  readonly candidateArchivedIds: Set<number>
}

function computeBulkTagKindBackfillPlan(
  db: DatabaseSync,
  input: PreviewBulkTagKindBackfillInput,
): ComputedBackfillPlan {
  const { source, targetKind, includeNonCustom } = normalizeAndValidateSourceInput(input)
  const hasArchivedAt = hasArchivedAtColumn(db)

  let parentTagId: number | null = null
  let parentTagName: string | null = null
  let candidateIds: number[] = []
  let extraArchivedDescendants = 0

  if (source === 'performer_aliases') {
    if (hasTable(db, 'performer_aliases')) {
      const rows = db
        .prepare('SELECT DISTINCT tag_id FROM performer_aliases ORDER BY tag_id ASC')
        .all() as Array<{ tag_id: number }>
      candidateIds = rows.map((r) => Number(r.tag_id))
    }
  } else {
    const parent = requireTag(db, input.parentTagId)
    assertNotArchived(parent)
    parentTagId = parent.id
    parentTagName = parent.name
    // Shared M5-A active-descendant DAG traversal helper (`archived_at IS NULL` along edges).
    const activeClosure = expandActiveTagDescendants(db, parent.id, hasArchivedAt)
    candidateIds = activeClosure.filter((id) => id !== parent.id)
    extraArchivedDescendants = countArchivedDirectChildrenOfSubtree(db, activeClosure, hasArchivedAt)
  }

  const tagRows = loadTagRowsByIds(db, candidateIds, hasArchivedAt)
  const pinnedTagIds = new Set<number>()
  if (hasTopTagGroupsTable(db)) {
    const pinnedRows = db
      .prepare('SELECT tag_id FROM top_tag_groups WHERE tag_id IS NOT NULL')
      .all() as Array<{ tag_id: number }>
    for (const row of pinnedRows) {
      pinnedTagIds.add(Number(row.tag_id))
    }
  }

  let alreadyMatchingCount = 0
  let skippedNonCustomCount = 0
  let skippedArchivedCount = extraArchivedDescendants
  const changes: BulkTagKindBackfillChangeItem[] = []
  const candidateKindById = new Map<number, TagKind>()
  const candidateArchivedIds = new Set<number>()

  for (const row of tagRows) {
    const id = Number(row.id)
    const currentKind = (
      VALID_TAG_KINDS.has(String(row.kind) as TagKind) ? String(row.kind) : 'custom'
    ) as TagKind
    candidateKindById.set(id, currentKind)

    if (row.archived_at !== null) {
      skippedArchivedCount += 1
      candidateArchivedIds.add(id)
      continue
    }
    if (currentKind === targetKind) {
      alreadyMatchingCount += 1
      continue
    }
    if (!includeNonCustom && currentKind !== 'custom') {
      skippedNonCustomCount += 1
      continue
    }
    changes.push({
      tagId: id,
      name: String(row.name),
      currentKind,
      targetKind,
      revision: Number(row.revision),
      isPinnedTopGroup: pinnedTagIds.has(id),
    })
  }

  changes.sort(
    (a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
      a.name.localeCompare(b.name) ||
      a.tagId - b.tagId,
  )

  return {
    preview: {
      ok: true,
      source,
      targetKind,
      parentTagId,
      parentTagName,
      includeNonCustom,
      changes,
      alreadyMatchingCount,
      skippedNonCustomCount,
      skippedArchivedCount,
    },
    candidateKindById,
    candidateArchivedIds,
  }
}

/**
 * `M5-C B1`: read-only preview of bulk `tags.kind` backfill (`performer_aliases` or active
 * descendants of a legacy parent tag). Performs zero database writes.
 */
export function previewBulkTagKindBackfill(
  db: DatabaseSync,
  input: PreviewBulkTagKindBackfillInput,
): BulkTagKindBackfillPreviewResult {
  try {
    return computeBulkTagKindBackfillPlan(db, input).preview
  } catch (error) {
    return toMutationError(error)
  }
}

function parseApplyGuards(input: ApplyBulkTagKindBackfillInput): {
  readonly confirmedSet: Set<number> | null
  readonly expectedPriorKindById: Map<number, TagKind>
} {
  let confirmedSet: Set<number> | null = null
  if (input.confirmedTagIds !== undefined) {
    if (!Array.isArray(input.confirmedTagIds)) {
      abort('INVALID_INPUT', 'confirmedTagIds must be an array of positive tag ids')
    }
    confirmedSet = new Set<number>()
    for (const id of input.confirmedTagIds) {
      if (!isPositiveInteger(id)) {
        abort('INVALID_INPUT', `Invalid tag id in confirmedTagIds: ${String(id)}`)
      }
      confirmedSet.add(id)
    }
  }

  const expectedPriorKindById = new Map<number, TagKind>()
  if (input.expectedPriorKinds !== undefined) {
    if (!Array.isArray(input.expectedPriorKinds)) {
      abort('INVALID_INPUT', 'expectedPriorKinds must be an array')
    }
    for (const entry of input.expectedPriorKinds) {
      if (!isPositiveInteger(entry?.tagId)) {
        abort('INVALID_INPUT', `Invalid tagId in expectedPriorKinds: ${String(entry?.tagId)}`)
      }
      if (typeof entry?.currentKind !== 'string' || !VALID_TAG_KINDS.has(entry.currentKind as TagKind)) {
        abort('INVALID_INPUT', `Invalid currentKind in expectedPriorKinds: ${String(entry?.currentKind)}`)
      }
      expectedPriorKindById.set(entry.tagId, entry.currentKind as TagKind)
    }
  }

  return { confirmedSet, expectedPriorKindById }
}

function assertExpectedPriorKinds(
  db: DatabaseSync,
  expectedPriorKindById: Map<number, TagKind>,
  targetKind: BulkTagKindBackfillTargetKind,
): void {
  if (expectedPriorKindById.size === 0) return
  const hasArchivedAt = hasArchivedAtColumn(db)
  const rows = loadTagRowsByIds(db, [...expectedPriorKindById.keys()], hasArchivedAt)
  const rowById = new Map(rows.map((r) => [Number(r.id), r]))

  for (const [tagId, expectedKind] of expectedPriorKindById) {
    const live = rowById.get(tagId)
    if (!live) {
      abort('TAG_NOT_FOUND', `Previewed tag #${tagId} no longer exists`)
    }
    if (live.archived_at !== null) {
      abort('TAG_ARCHIVED', `Previewed tag #${tagId} "${live.name}" was archived after preview`)
    }
    const liveKind = String(live.kind) as TagKind
    // Allow liveKind === targetKind so re-applying the same payload is cleanly idempotent (`B4`).
    if (liveKind !== expectedKind && liveKind !== targetKind) {
      abort(
        'REVISION_CONFLICT',
        `Tag #${tagId} "${live.name}" kind changed from "${expectedKind}" to "${liveKind}" since preview; re-run preview first`,
      )
    }
  }
}

/**
 * `M5-C B2 / B4`: atomically apply bulk `tags.kind` updates inside `runMutation`, bump `revision`,
 * unpin any affected category tags from `top_tag_groups`, record one `mutation_log` audit entry
 * containing prior kinds for reversibility, and leave the legacy parent tag and all `tag_parents`
 * edges untouched. Re-running on an already-backfilled set is an idempotent no-op (`mutationId: null`).
 */
export function applyBulkTagKindBackfill(
  db: DatabaseSync,
  input: ApplyBulkTagKindBackfillInput,
  options?: RunMutationOptions,
): ApplyBulkTagKindBackfillResult {
  try {
    const { confirmedSet, expectedPriorKindById } = parseApplyGuards(input)
    const precheck = computeBulkTagKindBackfillPlan(db, input)
    assertExpectedPriorKinds(db, expectedPriorKindById, precheck.preview.targetKind)

    const precheckScoped = confirmedSet
      ? precheck.preview.changes.filter((c) => confirmedSet.has(c.tagId))
      : precheck.preview.changes

    // B4 idempotency: when 0 tags need updating, avoid opening a write transaction or writing a no-op log.
    if (precheckScoped.length === 0) {
      return {
        ok: true,
        source: precheck.preview.source,
        targetKind: precheck.preview.targetKind,
        parentTagId: precheck.preview.parentTagId,
        updatedCount: 0,
        updatedTagIds: [],
        alreadyMatchingCount: precheck.preview.alreadyMatchingCount,
        skippedNonCustomCount: precheck.preview.skippedNonCustomCount,
        skippedArchivedCount: precheck.preview.skippedArchivedCount,
        unpinnedTopGroupCount: 0,
        mutationId: null,
      }
    }

    return runMutation(
      db,
      'tag.bulk_backfill_kind',
      (env) => {
        const livePlan = computeBulkTagKindBackfillPlan(env.db, input)
        assertExpectedPriorKinds(env.db, expectedPriorKindById, livePlan.preview.targetKind)

        const scopedChanges = confirmedSet
          ? livePlan.preview.changes.filter((c) => confirmedSet.has(c.tagId))
          : livePlan.preview.changes

        const hasTopGroups = hasTopTagGroupsTable(env.db)
        const updateKindStmt = env.db.prepare('UPDATE tags SET kind = ?, is_category = 0 WHERE id = ?')
        const deleteTopGroupStmt = hasTopGroups
          ? env.db.prepare('DELETE FROM top_tag_groups WHERE tag_id = ?')
          : null

        const updatedTagIds: number[] = []
        let unpinnedTopGroupCount = 0
        const auditChanges: Array<{
          readonly tagId: number
          readonly name: string
          readonly fromKind: TagKind
          readonly toKind: BulkTagKindBackfillTargetKind
          readonly revision: number
          readonly unpinnedTopGroup: boolean
        }> = []

        for (const change of scopedChanges) {
          updateKindStmt.run(livePlan.preview.targetKind, change.tagId)
          let unpinned = false
          if (deleteTopGroupStmt && change.isPinnedTopGroup) {
            const del = deleteTopGroupStmt.run(change.tagId)
            if (Number(del.changes) > 0) {
              unpinned = true
              unpinnedTopGroupCount += 1
            }
          }
          const revision = bumpTagRevision(env, change.tagId)
          updatedTagIds.push(change.tagId)
          auditChanges.push({
            tagId: change.tagId,
            name: change.name,
            fromKind: change.currentKind,
            toKind: livePlan.preview.targetKind,
            revision,
            unpinnedTopGroup: unpinned,
          })
        }

        return {
          payload: {
            source: livePlan.preview.source,
            parentTagId: livePlan.preview.parentTagId,
            parentTagName: livePlan.preview.parentTagName,
            targetKind: livePlan.preview.targetKind,
            includeNonCustom: livePlan.preview.includeNonCustom,
            updatedCount: updatedTagIds.length,
            unpinnedTopGroupCount,
            changes: auditChanges,
          },
          result: {
            source: livePlan.preview.source,
            targetKind: livePlan.preview.targetKind,
            parentTagId: livePlan.preview.parentTagId,
            updatedCount: updatedTagIds.length,
            updatedTagIds,
            alreadyMatchingCount: livePlan.preview.alreadyMatchingCount,
            skippedNonCustomCount: livePlan.preview.skippedNonCustomCount,
            skippedArchivedCount: livePlan.preview.skippedArchivedCount,
            unpinnedTopGroupCount,
          },
        }
      },
      options,
    )
  } catch (error) {
    return toMutationError(error)
  }
}
