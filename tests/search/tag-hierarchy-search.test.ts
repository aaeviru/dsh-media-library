import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { addTagParent, archiveTag, restoreTag, setTagTopGroup } from '../../src/mutations/index.ts'
import {
  listTagsInDatabase,
  searchMediaInDatabase,
  validateIsoDateBound,
} from '../../src/search/search-repository.ts'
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
    const costumeRow = byCostume.items.find((item) => item.id === mCostume)
    assert.equal(costumeRow?.tags.find((tag) => tag.id === costume)?.activeDescendantCount, 3)
    const uniformRow = byCostume.items.find((item) => item.id === mUniform)
    assert.equal(uniformRow?.tags.find((tag) => tag.id === uniform)?.activeDescendantCount, 2)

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

  it('B5: 100k media wide-hierarchy transitive searches (99 children / 200 matches and 499 children / 0 matches) stay well under 1000ms', async () => {
    const s = await openSeededDb()
    const wide99 = s.tag('WideParent99')
    const wide499 = s.tag('WideParent499')
    const noiseTag = s.tag('Noise')

    s.db.exec('BEGIN IMMEDIATE;')
    const insTagRow = s.db.prepare(
      `INSERT INTO tags (name, normalized_name, created_at, updated_at) VALUES (?, ?, 'now', 'now')`,
    )
    const insEdge = s.db.prepare(`INSERT INTO tag_parents (tag_id, parent_tag_id) VALUES (?, ?)`)

    const children99: number[] = []
    for (let c = 1; c <= 99; c++) {
      const cid = Number(insTagRow.run(`W99_Child_${c}`, `w99_child_${c}`).lastInsertRowid)
      insEdge.run(cid, wide99)
      children99.push(cid)
    }
    for (let c = 1; c <= 499; c++) {
      const cid = Number(insTagRow.run(`W499_Child_${c}`, `w499_child_${c}`).lastInsertRowid)
      insEdge.run(cid, wide499)
    }

    const insMedia = s.db.prepare(
      `INSERT INTO media_files (id, root_id, relative_path, filename, extension, media_date)
       VALUES (?, 'nas-main', ?, ?, 'mkv', ?)`,
    )
    const insMediaTag = s.db.prepare(
      `INSERT INTO media_tags (media_id, tag_id, source, created_at) VALUES (?, ?, 'manual', 'now')`,
    )
    // 100k media rows, every row bound to 1 tag; 200 rows distributed across the 99 active children
    for (let i = 1; i <= 100_000; i++) {
      const month = String((i % 12) + 1).padStart(2, '0')
      const day = String((i % 28) + 1).padStart(2, '0')
      insMedia.run(i, `dir/${i}.mkv`, `v${i}.mkv`, `2025-${month}-${day}`)
      if (i % 500 === 0) {
        insMediaTag.run(i, children99[(i / 500 - 1) % children99.length]!)
      } else {
        insMediaTag.run(i, noiseTag)
      }
    }
    s.db.exec('COMMIT;')

    const res99 = searchMediaInDatabase(s.db, { tagIds: [wide99], limit: 50 })
    assert.equal(res99.totalMatching, 200)
    assert.equal(res99.items.length, 50)
    assert.ok(
      res99.elapsedMs < 1000,
      `Expected < 1000ms for 100k wide-99 transitive search, got ${res99.elapsedMs}ms`,
    )

    const res499 = searchMediaInDatabase(s.db, { tagIds: [wide499], limit: 50 })
    assert.equal(res499.totalMatching, 0)
    assert.equal(res499.items.length, 0)
    assert.ok(
      res499.elapsedMs < 1000,
      `Expected < 1000ms for 100k wide-499 zero-match transitive search, got ${res499.elapsedMs}ms`,
    )
  })

  it('Issue #146 B5: validateIsoDateBound rejects non-existent calendar dates like 2025-02-30 and accepts valid leap dates', () => {
    assert.equal(validateIsoDateBound('2024-02-29', 'dateFrom'), '2024-02-29')
    assert.equal(validateIsoDateBound('2025-12-31', 'dateTo'), '2025-12-31')
    assert.throws(() => validateIsoDateBound('2025-02-30', 'dateFrom'), /Invalid dateFrom/)
    assert.throws(() => validateIsoDateBound('2025-02-29', 'dateFrom'), /Invalid dateFrom/)
    assert.throws(() => validateIsoDateBound('2025-04-31', 'dateTo'), /Invalid dateTo/)
  })

  it('Issue #146 B2: listTagsInDatabase handles >500 descendants under cat:<id> and other via CTE fallback', async () => {
    const s = await openSeededDb()
    const root = s.tag('HugeCategory')
    const outside = s.tag('OutsideOther')
    assert.equal(setTagTopGroup(s.db, { tagId: root, expectedRevision: 1, pinned: true }).ok, true)

    s.db.exec('BEGIN IMMEDIATE;')
    const insTag = s.db.prepare(
      `INSERT INTO tags (name, normalized_name, created_at, updated_at) VALUES (?, ?, 'now', 'now')`,
    )
    const insEdge = s.db.prepare(`INSERT INTO tag_parents (tag_id, parent_tag_id) VALUES (?, ?)`)
    for (let i = 1; i <= 520; i++) {
      const cid = Number(insTag.run(`HugeChild_${String(i).padStart(3, '0')}`, `hugechild_${String(i).padStart(3, '0')}`).lastInsertRowid)
      insEdge.run(cid, root)
    }
    s.db.exec('COMMIT;')

    const inCat = listTagsInDatabase(s.db, { topGroupKey: `cat:${root}`, query: 'hugechild_520', limit: 50 })
    assert.deepEqual(inCat.tags.map((t) => t.name), ['HugeChild_520'])

    const inOther = listTagsInDatabase(s.db, { topGroupKey: 'other', limit: 50 })
    assert.deepEqual(inOther.tags.map((t) => t.id), [outside])
  })

  it('Issue #146 B2: searchMediaInDatabase and listTagsInDatabase load full tag_parents graph at most once when categories are pinned', async () => {
    const s = await openSeededDb()
    const root = s.tag('PinnedRoot')
    const leaf = s.tag('LeafUnderRoot')
    assert.equal(addTagParent(s.db, { tagId: leaf, parentTagId: root, expectedRevision: 1 }).ok, true)
    assert.equal(setTagTopGroup(s.db, { tagId: root, expectedRevision: 1, pinned: true }).ok, true)

    const [mLeaf] = s.media(1)
    s.assoc(mLeaf!, leaf)

    const origPrepare = s.db.prepare.bind(s.db)
    let tagParentsSqls: string[] = []
    ;(s.db as unknown as { prepare: typeof s.db.prepare }).prepare = ((sql: string) => {
      if (/\btag_parents\b/i.test(sql)) {
        tagParentsSqls.push(sql)
      }
      return origPrepare(sql)
    }) as typeof s.db.prepare

    try {
      // Page has only leaf tag while category is pinned: hydrateMediaTagsMap must reuse activeChildrenMap (1 query total, not 2).
      const searchRes = searchMediaInDatabase(s.db, { limit: 10 })
      assert.equal(searchRes.items.length, 1)
      assert.equal(searchRes.items[0]?.tags[0]?.topGroupKey, `cat:${root}`)
      assert.equal(
        tagParentsSqls.length,
        1,
        `Expected hydrateMediaTagsMap to touch tag_parents at most once, got ${tagParentsSqls.length}:\n${tagParentsSqls.join('\n---\n')}`,
      )

      // listTagsInDatabase must load full active children map at most once (reused for activeDescendantCount).
      tagParentsSqls = []
      const tagsRes = listTagsInDatabase(s.db, { limit: 50 })
      const fullGraphScans = tagParentsSqls.filter((sql) => /FROM tag_parents tp\s+JOIN tags p[\s\S]*JOIN tags c/i.test(sql))
      assert.equal(tagsRes.tags.find((t) => t.id === root)?.activeDescendantCount, 1)
      assert.equal(
        fullGraphScans.length,
        1,
        `Expected listTagsInDatabase to run full tag_parents graph load once, got ${fullGraphScans.length}`,
      )
    } finally {
      ;(s.db as unknown as { prepare: typeof s.db.prepare }).prepare = origPrepare
    }
  })
})
