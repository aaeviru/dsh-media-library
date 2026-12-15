import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { addTagParent, archiveTag, restoreTag } from '../../src/mutations/index.ts'
import { searchMediaInDatabase } from '../../src/search/search-repository.ts'
import { openSeededDb } from '../mutations/helpers.ts'

describe('M5-A (#125) transitive active-descendant search & 100k performance', () => {
  it('B1: selecting a parent tag transitively matches direct, child, grandchild, and multi-parent DAG media', async () => {
    const s = await openSeededDb()
    const costume = s.tag('Costume')
    const uniform = s.tag('Uniform')
    const office = s.tag('Office')
    const ol = s.tag('OL')
    const sailor = s.tag('Sailor')
    const unrelated = s.tag('Outdoor')

    // Costume <- Uniform <- OL, Costume <- Uniform <- Sailor, Office <- OL
    assert.equal(addTagParent(s.db, { tagId: uniform, parentTagId: costume, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: ol, parentTagId: uniform, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: ol, parentTagId: office, expectedRevision: 2 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: sailor, parentTagId: uniform, expectedRevision: 1 }).ok, true)

    const [mCostume, mUniform, mOl, mSailor, mUnrelated] = s.media(5)
    s.assoc(mCostume!, costume)
    s.assoc(mUniform!, uniform)
    s.assoc(mOl!, ol)
    s.assoc(mSailor!, sailor)
    s.assoc(mUnrelated!, unrelated)

    // Searching Costume matches mCostume, mUniform, mOl, mSailor (not mUnrelated)
    const byCostume = searchMediaInDatabase(s.db, { tagIds: [costume] })
    assert.equal(byCostume.totalMatching, 4)
    assert.deepEqual(
      byCostume.items.map((item) => item.id).sort((a, b) => a - b),
      [mCostume, mUniform, mOl, mSailor],
    )

    // Searching by tag name/alias resolves to Costume and also expands transitively
    s.alias(costume, 'cosplay_alias')
    const byAlias = searchMediaInDatabase(s.db, { tagNamesOrAliases: ['cosplay_alias'] })
    assert.equal(byAlias.totalMatching, 4)

    // Multi-tag AND intersects each selected tag's descendant closure: Costume AND Office -> only mOl
    const intersection = searchMediaInDatabase(s.db, { tagIds: [costume, office] })
    assert.equal(intersection.totalMatching, 1)
    assert.equal(intersection.items[0]?.id, mOl)
  })

  it('B1: archiving an intermediate parent stops traversal while preserving direct search on archived tags', async () => {
    const s = await openSeededDb()
    const root = s.tag('Root')
    const mid = s.tag('Mid')
    const leaf = s.tag('Leaf')
    const altMid = s.tag('AltMid')

    assert.equal(addTagParent(s.db, { tagId: mid, parentTagId: root, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: leaf, parentTagId: mid, expectedRevision: 1 }).ok, true)

    const [mRoot, mMid, mLeaf] = s.media(3)
    s.assoc(mRoot!, root)
    s.assoc(mMid!, mid)
    s.assoc(mLeaf!, leaf)

    assert.equal(searchMediaInDatabase(s.db, { tagIds: [root] }).totalMatching, 3)

    // Archive Mid: Root search now only hits mRoot (stops at archived Mid, does not reach mLeaf)
    assert.equal(archiveTag(s.db, { tagId: mid, expectedRevision: 2 }).ok, true)
    const afterArchive = searchMediaInDatabase(s.db, { tagIds: [root] })
    assert.deepEqual(
      afterArchive.items.map((i) => i.id),
      [mRoot],
    )

    // Explicit search on archived Mid still finds its directly bound media (mMid), without expanding to mLeaf
    const archivedDirect = searchMediaInDatabase(s.db, { tagIds: [mid] })
    assert.deepEqual(
      archivedDirect.items.map((i) => i.id),
      [mMid],
    )

    // If Leaf also has an active path Root <- AltMid <- Leaf, Root reaches Leaf via AltMid
    assert.equal(addTagParent(s.db, { tagId: altMid, parentTagId: root, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: leaf, parentTagId: altMid, expectedRevision: 2 }).ok, true)
    const viaAlt = searchMediaInDatabase(s.db, { tagIds: [root] })
    assert.deepEqual(
      viaAlt.items.map((i) => i.id).sort((a, b) => a - b),
      [mRoot, mLeaf],
    )

    // Restoring Mid restores full traversal
    assert.equal(restoreTag(s.db, { tagId: mid, expectedRevision: 3 }).ok, true)
    assert.equal(searchMediaInDatabase(s.db, { tagIds: [root] }).totalMatching, 3)
  })

  it('B5: preserves keyset pagination and sorting integrity under transitive parent search', async () => {
    const s = await openSeededDb()
    const parent = s.tag('Parent')
    const childA = s.tag('ChildA')
    const childB = s.tag('ChildB')
    assert.equal(addTagParent(s.db, { tagId: childA, parentTagId: parent, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: childB, parentTagId: parent, expectedRevision: 1 }).ok, true)

    const ids = s.media(7)
    for (let i = 0; i < ids.length; i++) {
      s.db
        .prepare('UPDATE media_files SET media_date = ?, filename = ? WHERE id = ?')
        .run(`2026-01-0${i + 1}`, `clip_${String(i + 1).padStart(2, '0')}.mkv`, ids[i]!)
      s.assoc(ids[i]!, i % 2 === 0 ? childA : childB)
    }

    const collected: number[] = []
    let cursor: string | undefined
    while (true) {
      const page = searchMediaInDatabase(s.db, {
        tagIds: [parent],
        sortBy: 'filename',
        sortOrder: 'asc',
        limit: 3,
        cursor,
      })
      assert.equal(page.totalMatching, 7)
      collected.push(...page.items.map((item) => item.id))
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }

    assert.deepEqual(collected, ids)
  })

  it('B5: 100k media transitive parent search stays well under 1000ms', async () => {
    const s = await openSeededDb()
    const root = s.tag('PerfRoot')
    const branch1 = s.tag('PerfBranch1')
    const branch2 = s.tag('PerfBranch2')
    const leaf1 = s.tag('PerfLeaf1')
    const leaf2 = s.tag('PerfLeaf2')
    const noiseTag = s.tag('Noise')

    assert.equal(addTagParent(s.db, { tagId: branch1, parentTagId: root, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: branch2, parentTagId: root, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: leaf1, parentTagId: branch1, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: leaf2, parentTagId: branch2, expectedRevision: 1 }).ok, true)

    s.db.exec('BEGIN IMMEDIATE;')
    const insMedia = s.db.prepare(
      `INSERT INTO media_files (id, root_id, relative_path, filename, extension, media_date)
       VALUES (?, 'nas-main', ?, ?, 'mkv', ?)`,
    )
    const insTag = s.db.prepare(
      `INSERT INTO media_tags (media_id, tag_id, source, created_at) VALUES (?, ?, 'manual', 'now')`,
    )
    for (let i = 1; i <= 100_000; i++) {
      const month = String((i % 12) + 1).padStart(2, '0')
      const day = String((i % 28) + 1).padStart(2, '0')
      insMedia.run(i, `dir/${i}.mkv`, `v${i}.mkv`, `2025-${month}-${day}`)
      if (i % 500 === 0) {
        insTag.run(i, i % 1000 === 0 ? leaf1 : leaf2)
      } else if (i % 25 === 0) {
        insTag.run(i, noiseTag)
      }
    }
    s.db.exec('COMMIT;')

    const result = searchMediaInDatabase(s.db, { tagIds: [root], limit: 50 })
    assert.equal(result.totalMatching, 200)
    assert.equal(result.items.length, 50)
    assert.ok(result.elapsedMs < 1000, `Expected < 1000ms for 100k transitive parent search, got ${result.elapsedMs}ms`)
  })
})
