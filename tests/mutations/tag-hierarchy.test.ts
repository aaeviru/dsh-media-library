import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  addTagParent,
  archiveTag,
  removeTagParent,
  restoreTag,
} from '../../src/mutations/index.ts'
import { listTagsInDatabase } from '../../src/search/search-repository.ts'
import { MediaLibrarySpikeService } from '../../src/spike-service.ts'
import { openSeededDb, tagRow } from './helpers.ts'

describe('M5-A (#125) tag_parents mutations & hierarchy summaries', () => {
  it('B2: adds and removes multi-parent DAG edges with revision bump and audit rows', async () => {
    const s = await openSeededDb()
    const root = s.tag('Costume')
    const uniform = s.tag('Uniform')
    const office = s.tag('Office')
    const ol = s.tag('OL Suit')

    const r1 = addTagParent(s.db, { tagId: uniform, parentTagId: root, expectedRevision: 1 })
    assert.equal(r1.ok, true)
    if (!r1.ok) return
    assert.equal(r1.revision, 2)

    // Multi-parent diamond/DAG: OL Suit -> Uniform & OL Suit -> Office
    const r2 = addTagParent(s.db, { tagId: ol, parentTagId: uniform, expectedRevision: 1 })
    assert.equal(r2.ok, true)
    if (!r2.ok) return
    assert.equal(r2.revision, 2)

    const r3 = addTagParent(s.db, { tagId: ol, parentTagId: office, expectedRevision: r2.revision })
    assert.equal(r3.ok, true)
    if (!r3.ok) return
    assert.equal(r3.revision, 3)

    // Remove one parent edge
    const r4 = removeTagParent(s.db, { tagId: ol, parentTagId: office, expectedRevision: r3.revision })
    assert.equal(r4.ok, true)
    if (!r4.ok) return
    assert.equal(r4.revision, 4)

    assert.equal(tagRow(s.db, ol).revision, 4)
    assert.equal(s.logCount(), 4)
    const actions = (
      s.db.prepare('SELECT action FROM mutation_log ORDER BY id').all() as Array<{ action: string }>
    ).map((row) => row.action)
    assert.deepEqual(actions, [
      'tag_parent.add',
      'tag_parent.add',
      'tag_parent.add',
      'tag_parent.remove',
    ])
  })

  it('B2: rejects self-loops, cycles (direct, transitive, and via archived node), duplicates, stale revisions, and archived endpoints with full rollback', async () => {
    const s = await openSeededDb()
    const a = s.tag('A')
    const b = s.tag('B')
    const c = s.tag('C')
    const archivedTag = s.tag('Archived')
    const archRes = archiveTag(s.db, { tagId: archivedTag, expectedRevision: 1 })
    assert.equal(archRes.ok, true)

    // Build chain C -> B -> A
    assert.equal(addTagParent(s.db, { tagId: b, parentTagId: a, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: c, parentTagId: b, expectedRevision: 1 }).ok, true)

    const before = s.snapshot()
    const logBefore = s.logCount()

    // Self-loop
    const selfLoop = addTagParent(s.db, { tagId: a, parentTagId: a, expectedRevision: 1 })
    assert.equal(selfLoop.ok, false)
    if (!selfLoop.ok) assert.equal(selfLoop.code, 'INVALID_INPUT')

    // Duplicate edge
    const dup = addTagParent(s.db, { tagId: b, parentTagId: a, expectedRevision: 2 })
    assert.equal(dup.ok, false)
    if (!dup.ok) assert.equal(dup.code, 'TAG_PARENT_CONFLICT')

    // Stale revision
    const stale = addTagParent(s.db, { tagId: b, parentTagId: c, expectedRevision: 1 })
    assert.equal(stale.ok, false)
    if (!stale.ok) assert.equal(stale.code, 'REVISION_CONFLICT')

    // Direct 2-cycle: A -> B (when B -> A exists)
    const directCycle = addTagParent(s.db, { tagId: a, parentTagId: b, expectedRevision: 1 })
    assert.equal(directCycle.ok, false)
    if (!directCycle.ok) assert.equal(directCycle.code, 'TAG_PARENT_CYCLE')

    // Transitive 3-cycle: A -> C (when C -> B -> A exists)
    const transCycle = addTagParent(s.db, { tagId: a, parentTagId: c, expectedRevision: 1 })
    assert.equal(transCycle.ok, false)
    if (!transCycle.ok) assert.equal(transCycle.code, 'TAG_PARENT_CYCLE')

    // Archived parent and archived child
    const archParent = addTagParent(s.db, { tagId: a, parentTagId: archivedTag, expectedRevision: 1 })
    assert.equal(archParent.ok, false)
    if (!archParent.ok) assert.equal(archParent.code, 'TAG_ARCHIVED')

    const archChild = addTagParent(s.db, { tagId: archivedTag, parentTagId: a, expectedRevision: 2 })
    assert.equal(archChild.ok, false)
    if (!archChild.ok) assert.equal(archChild.code, 'TAG_ARCHIVED')

    // Missing edge on remove
    const missingRemove = removeTagParent(s.db, { tagId: a, parentTagId: b, expectedRevision: 1 })
    assert.equal(missingRemove.ok, false)
    if (!missingRemove.ok) assert.equal(missingRemove.code, 'TAG_PARENT_NOT_FOUND')

    // Zero trace left by any rejected mutation
    assert.equal(s.snapshot(), before)
    assert.equal(s.logCount(), logBefore)

    // Cycle check still blocks cycles passing through an archived intermediate node (B)
    assert.equal(archiveTag(s.db, { tagId: b, expectedRevision: 2 }).ok, true)
    const archivedPathCycle = addTagParent(s.db, { tagId: a, parentTagId: c, expectedRevision: 1 })
    assert.equal(archivedPathCycle.ok, false)
    if (!archivedPathCycle.ok) assert.equal(archivedPathCycle.code, 'TAG_PARENT_CYCLE')

    // B2: removeTagParent also rejects archived parent endpoint with zero trace
    const beforeRemoveArchived = s.snapshot()
    const logsBeforeRemoveArchived = s.logCount()
    const removeArchivedParent = removeTagParent(s.db, { tagId: c, parentTagId: b, expectedRevision: 2 })
    assert.equal(removeArchivedParent.ok, false)
    if (!removeArchivedParent.ok) assert.equal(removeArchivedParent.code, 'TAG_ARCHIVED')
    assert.equal(s.snapshot(), beforeRemoveArchived)
    assert.equal(s.logCount(), logsBeforeRemoveArchived)
  })

  it('B3: listTagsInDatabase hydrates parentIds, childIds, parents, children, and activeDescendantCount even under query filter', async () => {
    const s = await openSeededDb()
    const root = s.tag('RootCat')
    const mid = s.tag('MidCat')
    const leaf = s.tag('LeafSpecial')
    const extraParent = s.tag('AltParent')

    assert.equal(addTagParent(s.db, { tagId: mid, parentTagId: root, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: leaf, parentTagId: mid, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: leaf, parentTagId: extraParent, expectedRevision: 2 }).ok, true)

    // Filtered query returning only LeafSpecial still exposes full parent refs
    const filtered = listTagsInDatabase(s.db, { query: 'LeafSpecial' })
    assert.equal(filtered.tags.length, 1)
    const leafSummary = filtered.tags[0]!
    assert.deepEqual(leafSummary.parentIds, [extraParent, mid])
    assert.deepEqual(leafSummary.childIds, [])
    assert.deepEqual(
      leafSummary.parents?.map((p) => p.name),
      ['AltParent', 'MidCat'],
    )
    assert.equal(leafSummary.activeDescendantCount, 0)

    // RootCat sees MidCat as direct child and 2 active descendants (MidCat + LeafSpecial)
    const rootOnly = listTagsInDatabase(s.db, { query: 'RootCat' }).tags[0]!
    assert.deepEqual(rootOnly.childIds, [mid])
    assert.equal(rootOnly.activeDescendantCount, 2)

    // Archiving MidCat stops active descendant traversal from RootCat -> 0 active descendants
    assert.equal(archiveTag(s.db, { tagId: mid, expectedRevision: 2 }).ok, true)
    const rootAfterArchive = listTagsInDatabase(s.db, { query: 'RootCat' }).tags[0]!
    assert.equal(rootAfterArchive.activeDescendantCount, 0)
    assert.equal(rootAfterArchive.children?.[0]?.archived, true)

    // Restoring MidCat restores activeDescendantCount to 2
    assert.equal(restoreTag(s.db, { tagId: mid, expectedRevision: 3 }).ok, true)
    const rootAfterRestore = listTagsInDatabase(s.db, { query: 'RootCat' }).tags[0]!
    assert.equal(rootAfterRestore.activeDescendantCount, 2)

    // Explicit tagIds lookup fetches low-frequency targets outside top-N pages
    const byExplicitId = listTagsInDatabase(s.db, { tagIds: [leaf], limit: 1, includeArchived: true })
    assert.equal(byExplicitId.tags.length, 1)
    assert.equal(byExplicitId.tags[0]?.id, leaf)
    assert.deepEqual(byExplicitId.tags[0]?.parentIds, [extraParent, mid])
  })

  it('B2: SpikeService exposes addTagParent/removeTagParent and blocks writes in degraded mode', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m5a-service-'))
    try {
      const dbPath = path.join(tmpDir, 'lib.sqlite3')
      const svc = new MediaLibrarySpikeService({ baseDir: tmpDir, dbPath })
      await svc.initialize()
      const parent = await svc.createTag({ name: 'SvcParent' })
      const child = await svc.createTag({ name: 'SvcChild' })
      assert.equal(parent.ok, true)
      assert.equal(child.ok, true)
      if (!parent.ok || !child.ok) return

      const added = await svc.addTagParent({
        tagId: child.tagId,
        parentTagId: parent.tagId,
        expectedRevision: child.revision,
      })
      assert.equal(added.ok, true)
      if (!added.ok) return

      const listed = await svc.listTags({ query: 'SvcParent' })
      assert.equal(listed.tags[0]?.activeDescendantCount, 1)
      assert.deepEqual(listed.tags[0]?.childIds, [child.tagId])

      const removed = await svc.removeTagParent({
        tagId: child.tagId,
        parentTagId: parent.tagId,
        expectedRevision: added.revision,
      })
      assert.equal(removed.ok, true)

      // Degraded mode (unsupported schema version) refuses addTagParent
      const degradedSvc = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        dbPath,
        supportedMaxVersion: 1,
      })
      await degradedSvc.initialize()
      const blocked = await degradedSvc.addTagParent({
        tagId: child.tagId,
        parentTagId: parent.tagId,
        expectedRevision: removed.ok ? removed.revision : 1,
      })
      assert.equal(blocked.ok, false)
      if (!blocked.ok) assert.equal(blocked.code, 'READ_ONLY_DEGRADED')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
