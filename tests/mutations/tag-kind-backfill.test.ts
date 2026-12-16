import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  addTagParent,
  applyBulkTagKindBackfill,
  archiveTag,
  listTopTagGroups,
  previewBulkTagKindBackfill,
  setTagTopGroup,
  updateTagKind,
} from '../../src/mutations/index.ts'
import { openSeededDb } from './helpers.ts'

describe('M5-C (#127) previewable bulk tags.kind backfill', () => {
  it('B1/B2/B4: performer_aliases preview is read-only, apply updates custom targets atomically with audit log, and re-run is idempotent', async () => {
    const s = await openSeededDb()
    const perfCustom = s.tag('LegacyActressA')
    const perfAlready = s.tag('AlreadyPerformer')
    const perfNonCustom = s.tag('StudioAliased')
    const perfArchived = s.tag('ArchivedActress')
    const unrelated = s.tag('UnrelatedCustom')

    assert.equal(updateTagKind(s.db, { tagId: perfAlready, kind: 'performer', expectedRevision: 1 }).ok, true)
    assert.equal(updateTagKind(s.db, { tagId: perfNonCustom, kind: 'studio', expectedRevision: 1 }).ok, true)
    assert.equal(archiveTag(s.db, { tagId: perfArchived, expectedRevision: 1 }).ok, true)
    // Pin perfCustom as a top-level category first to verify bulk backfill unpins structural tags cleanly
    assert.equal(setTagTopGroup(s.db, { tagId: perfCustom, pinned: true, expectedRevision: 1 }).ok, true)

    const insertAlias = s.db.prepare(
      `INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
       VALUES (?, ?, ?, 'auto', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    )
    insertAlias.run('legacyactressa', 'LegacyActressA', perfCustom)
    insertAlias.run('legacyactressa_alt', 'LegacyActressA Alt', perfCustom) // duplicate tag_id must dedupe
    insertAlias.run('alreadyperformer', 'AlreadyPerformer', perfAlready)
    insertAlias.run('studioaliased', 'StudioAliased', perfNonCustom)
    insertAlias.run('archivedactress', 'ArchivedActress', perfArchived)

    const logCountBefore = Number(
      (s.db.prepare('SELECT COUNT(*) AS c FROM mutation_log').get() as { c: number }).c,
    )

    // B1: Read-only preview (default custom-only)
    const preview = previewBulkTagKindBackfill(s.db, { source: 'performer_aliases' })
    assert.equal(preview.ok, true)
    if (!preview.ok) return
    assert.equal(preview.source, 'performer_aliases')
    assert.equal(preview.targetKind, 'performer')
    assert.equal(preview.parentTagId, null)
    assert.equal(preview.includeNonCustom, false)
    assert.equal(preview.changes.length, 1)
    assert.equal(preview.changes[0]!.tagId, perfCustom)
    assert.equal(preview.changes[0]!.currentKind, 'custom')
    assert.equal(preview.changes[0]!.targetKind, 'performer')
    assert.equal(preview.changes[0]!.isPinnedTopGroup, true)
    assert.equal(preview.alreadyMatchingCount, 1)
    assert.equal(preview.skippedNonCustomCount, 1)
    assert.equal(preview.skippedArchivedCount, 1)

    // Verify preview performed zero writes
    const logCountAfterPreview = Number(
      (s.db.prepare('SELECT COUNT(*) AS c FROM mutation_log').get() as { c: number }).c,
    )
    assert.equal(logCountAfterPreview, logCountBefore)
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(perfCustom) as { kind: string }).kind,
      'custom',
    )

    // Preview with includeNonCustom: true surfaces perfNonCustom explicitly
    const previewAll = previewBulkTagKindBackfill(s.db, {
      source: 'performer_aliases',
      includeNonCustom: true,
    })
    assert.equal(previewAll.ok, true)
    if (!previewAll.ok) return
    assert.deepEqual(
      previewAll.changes.map((c) => c.tagId).sort((a, b) => a - b),
      [perfCustom, perfNonCustom].sort((a, b) => a - b),
    )
    assert.equal(previewAll.skippedNonCustomCount, 0)

    // B2: Apply default preview
    const applied = applyBulkTagKindBackfill(s.db, {
      source: 'performer_aliases',
      confirmedTagIds: preview.changes.map((c) => c.tagId),
      expectedPriorKinds: preview.changes.map((c) => ({ tagId: c.tagId, currentKind: c.currentKind })),
    })
    assert.equal(applied.ok, true)
    if (!applied.ok) return
    assert.equal(applied.updatedCount, 1)
    assert.deepEqual(applied.updatedTagIds, [perfCustom])
    assert.equal(applied.unpinnedTopGroupCount, 1)
    assert.ok(typeof applied.mutationId === 'number' && applied.mutationId > 0)

    // Verify DB state & unpinning & untouched non-custom/unrelated tags
    const perfCustomRow = s.db
      .prepare('SELECT kind, revision, is_category FROM tags WHERE id = ?')
      .get(perfCustom) as { kind: string; revision: number; is_category: number }
    assert.equal(perfCustomRow.kind, 'performer')
    assert.equal(perfCustomRow.revision, 3) // r1 -> r2 (pin) -> r3 (backfill)
    assert.equal(perfCustomRow.is_category, 0)
    assert.equal(listTopTagGroups(s.db).some((g) => g.tagId === perfCustom), false)
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(perfNonCustom) as { kind: string }).kind,
      'studio',
    )
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(unrelated) as { kind: string }).kind,
      'custom',
    )

    // Verify mutation_log audit entry records prior kind for reversibility
    const logRow = s.db
      .prepare('SELECT action, payload_json FROM mutation_log WHERE id = ?')
      .get(applied.mutationId) as { action: string; payload_json: string }
    assert.equal(logRow.action, 'tag.bulk_backfill_kind')
    const payload = JSON.parse(logRow.payload_json) as {
      source: string
      targetKind: string
      changes: Array<{ tagId: number; fromKind: string; toKind: string; unpinnedTopGroup: boolean }>
    }
    assert.equal(payload.source, 'performer_aliases')
    assert.equal(payload.targetKind, 'performer')
    assert.equal(payload.changes.length, 1)
    assert.equal(payload.changes[0]!.tagId, perfCustom)
    assert.equal(payload.changes[0]!.fromKind, 'custom')
    assert.equal(payload.changes[0]!.toKind, 'performer')
    assert.equal(payload.changes[0]!.unpinnedTopGroup, true)

    // B4: Running preview and apply a second time is cleanly idempotent
    const preview2 = previewBulkTagKindBackfill(s.db, { source: 'performer_aliases' })
    assert.equal(preview2.ok, true)
    if (!preview2.ok) return
    assert.equal(preview2.changes.length, 0)
    assert.equal(preview2.alreadyMatchingCount, 2)

    const logCountBeforeSecondApply = Number(
      (s.db.prepare('SELECT COUNT(*) AS c FROM mutation_log').get() as { c: number }).c,
    )
    const applied2 = applyBulkTagKindBackfill(s.db, {
      source: 'performer_aliases',
      confirmedTagIds: preview.changes.map((c) => c.tagId),
      expectedPriorKinds: preview.changes.map((c) => ({ tagId: c.tagId, currentKind: c.currentKind })),
    })
    assert.equal(applied2.ok, true)
    if (!applied2.ok) return
    assert.equal(applied2.updatedCount, 0)
    assert.deepEqual(applied2.updatedTagIds, [])
    assert.equal(applied2.mutationId, null)
    assert.equal(
      Number((s.db.prepare('SELECT COUNT(*) AS c FROM mutation_log').get() as { c: number }).c),
      logCountBeforeSecondApply,
    )
    assert.equal(
      (s.db.prepare('SELECT revision FROM tags WHERE id = ?').get(perfCustom) as { revision: number }).revision,
      3,
    )
  })

  it('B1/B2/B4: parent_descendants traverses active DAG only, preserves parent tag and all tag_parents edges, and guards against concurrent kind drift', async () => {
    const s = await openSeededDb()
    const legacyParent = s.tag('LegacySellersParent')
    const directChild = s.tag('SellerOne')
    const grandChild = s.tag('SellerSubBrand')
    const alreadySeller = s.tag('SellerAlready')
    const existingPerformer = s.tag('PerformerUnderParent')
    const archivedMid = s.tag('ArchivedMid')
    const underArchived = s.tag('HiddenUnderArchived')

    assert.equal(updateTagKind(s.db, { tagId: alreadySeller, kind: 'seller', expectedRevision: 1 }).ok, true)
    assert.equal(updateTagKind(s.db, { tagId: existingPerformer, kind: 'performer', expectedRevision: 1 }).ok, true)

    assert.equal(addTagParent(s.db, { tagId: directChild, parentTagId: legacyParent, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: grandChild, parentTagId: directChild, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: alreadySeller, parentTagId: legacyParent, expectedRevision: 2 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: existingPerformer, parentTagId: legacyParent, expectedRevision: 2 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: archivedMid, parentTagId: legacyParent, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: underArchived, parentTagId: archivedMid, expectedRevision: 1 }).ok, true)

    // Archive archivedMid — active-descendant traversal must stop here and NOT include underArchived
    assert.equal(archiveTag(s.db, { tagId: archivedMid, expectedRevision: 2 }).ok, true)

    const edgesBefore = (
      s.db.prepare('SELECT tag_id, parent_tag_id FROM tag_parents ORDER BY tag_id, parent_tag_id').all() as Array<{
        tag_id: number
        parent_tag_id: number
      }>
    ).map((r) => ({ tag_id: Number(r.tag_id), parent_tag_id: Number(r.parent_tag_id) }))

    const preview = previewBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
    })
    assert.equal(preview.ok, true)
    if (!preview.ok) return
    assert.equal(preview.parentTagId, legacyParent)
    assert.equal(preview.parentTagName, 'LegacySellersParent')
    assert.deepEqual(
      preview.changes.map((c) => c.tagId).sort((a, b) => a - b),
      [directChild, grandChild].sort((a, b) => a - b),
    )
    assert.equal(preview.alreadyMatchingCount, 1)
    assert.equal(preview.skippedNonCustomCount, 1) // existingPerformer NOT silently overwritten
    assert.equal(preview.skippedArchivedCount, 1) // archivedMid counted as skipped

    // Simulate concurrent drift on grandChild (custom -> studio) before applying the stale preview
    assert.equal(updateTagKind(s.db, { tagId: grandChild, kind: 'studio', expectedRevision: 2 }).ok, true)
    const driftedApply = applyBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
      confirmedTagIds: preview.changes.map((c) => c.tagId),
      expectedPriorKinds: preview.changes.map((c) => ({ tagId: c.tagId, currentKind: c.currentKind })),
    })
    assert.equal(driftedApply.ok, false)
    if (!driftedApply.ok) {
      assert.equal(driftedApply.code, 'REVISION_CONFLICT')
    }
    // Atomic rollback: directChild must remain 'custom'
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(directChild) as { kind: string }).kind,
      'custom',
    )

    // Re-preview after drift (custom-only now includes only directChild; grandChild is skipped as non-custom)
    const freshPreview = previewBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
    })
    assert.equal(freshPreview.ok, true)
    if (!freshPreview.ok) return
    assert.deepEqual(freshPreview.changes.map((c) => c.tagId), [directChild])
    assert.equal(freshPreview.skippedNonCustomCount, 2) // existingPerformer + grandChild(studio)

    const applied = applyBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
      confirmedTagIds: freshPreview.changes.map((c) => c.tagId),
      expectedPriorKinds: freshPreview.changes.map((c) => ({ tagId: c.tagId, currentKind: c.currentKind })),
    })
    assert.equal(applied.ok, true)
    if (!applied.ok) return
    assert.equal(applied.updatedCount, 1)
    assert.deepEqual(applied.updatedTagIds, [directChild])

    // Legacy parent tag and ALL tag_parents edges must be untouched; underArchived stayed 'custom'
    const parentRow = s.db
      .prepare('SELECT kind, archived_at FROM tags WHERE id = ?')
      .get(legacyParent) as { kind: string; archived_at: string | null }
    assert.equal(parentRow.kind, 'custom')
    assert.equal(parentRow.archived_at, null)
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(underArchived) as { kind: string }).kind,
      'custom',
    )
    const edgesAfter = (
      s.db.prepare('SELECT tag_id, parent_tag_id FROM tag_parents ORDER BY tag_id, parent_tag_id').all() as Array<{
        tag_id: number
        parent_tag_id: number
      }>
    ).map((r) => ({ tag_id: Number(r.tag_id), parent_tag_id: Number(r.parent_tag_id) }))
    assert.deepEqual(edgesAfter, edgesBefore)

    // Validation errors
    const badPerformerTarget = previewBulkTagKindBackfill(s.db, {
      source: 'performer_aliases',
      targetKind: 'seller',
    })
    assert.equal(badPerformerTarget.ok, false)
    const archivedParentRes = previewBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: archivedMid,
      targetKind: 'seller',
    })
    assert.equal(archivedParentRes.ok, false)
    if (!archivedParentRes.ok) {
      assert.equal(archivedParentRes.code, 'TAG_ARCHIVED')
    }

    // Applying with includeNonCustom: true updates explicitly previewed non-custom descendants
    const nonCustomPreview = previewBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
      includeNonCustom: true,
    })
    assert.equal(nonCustomPreview.ok, true)
    if (!nonCustomPreview.ok) return
    assert.deepEqual(
      nonCustomPreview.changes.map((c) => c.tagId).sort((a, b) => a - b),
      [existingPerformer, grandChild].sort((a, b) => a - b),
    )

    // Archiving one previewed tag before apply aborts with TAG_ARCHIVED and rolls back atomically
    const grandRev = (s.db.prepare('SELECT revision FROM tags WHERE id = ?').get(grandChild) as { revision: number }).revision
    assert.equal(archiveTag(s.db, { tagId: grandChild, expectedRevision: grandRev }).ok, true)
    const archivedApply = applyBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
      includeNonCustom: true,
      confirmedTagIds: nonCustomPreview.changes.map((c) => c.tagId),
      expectedPriorKinds: nonCustomPreview.changes.map((c) => ({ tagId: c.tagId, currentKind: c.currentKind })),
    })
    assert.equal(archivedApply.ok, false)
    if (!archivedApply.ok) {
      assert.equal(archivedApply.code, 'TAG_ARCHIVED')
    }
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(existingPerformer) as { kind: string }).kind,
      'performer',
    )

    // Re-preview after archive leaves only existingPerformer; applying updates it to seller
    const nonCustomFresh = previewBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
      includeNonCustom: true,
    })
    assert.equal(nonCustomFresh.ok, true)
    if (!nonCustomFresh.ok) return
    assert.deepEqual(nonCustomFresh.changes.map((c) => c.tagId), [existingPerformer])
    const nonCustomApply = applyBulkTagKindBackfill(s.db, {
      source: 'parent_descendants',
      parentTagId: legacyParent,
      targetKind: 'seller',
      includeNonCustom: true,
      confirmedTagIds: [existingPerformer],
      expectedPriorKinds: [{ tagId: existingPerformer, currentKind: 'performer' }],
    })
    assert.equal(nonCustomApply.ok, true)
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(existingPerformer) as { kind: string }).kind,
      'seller',
    )
  })
})
