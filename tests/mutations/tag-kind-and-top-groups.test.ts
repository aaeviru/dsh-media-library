import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  applyMediaBackfill,
  buildBackfillDraftFromMetadata,
} from '../../src/backfill/backfill-service.ts'
import {
  fetchMetadataForManifest,
  reviewIngestionManifest,
} from '../../src/ingestion/manifest-store.ts'
import { commitIngestionManifest } from '../../src/ingestion/commit-reconcile.ts'
import type { IngestionFileOps } from '../../src/fs-safe-ops.ts'
import type { MetadataFetcher } from '../../src/ingestion/metadata-fetcher.ts'
import {
  addTagParent,
  archiveTag,
  listTopTagGroups,
  mergeTags,
  reorderTopTagGroups,
  requestTagDeletion,
  restoreTag,
  setTagTopGroup,
  updateTagKind,
} from '../../src/mutations/index.ts'
import {
  listTagsInDatabase,
  searchMediaInDatabase,
} from '../../src/search/search-repository.ts'
import { openSeededDb } from './helpers.ts'

describe('M5-B (#126) tags.kind, top_tag_groups, and structured ingestion/backfill classification', () => {
  it('B4: updateTagKind enforces revision, rejects archived/invalid kinds, unpins structural tags, and mergeTags preserves target.kind', async () => {
    const s = await openSeededDb()
    const t1 = s.tag('SellerAlpha')
    const t2 = s.tag('CustomSource')
    const tArch = s.tag('ArchivedTag')

    // Pin t1 first, then move t1 -> seller (must auto-unpin from top_tag_groups)
    const pinned = setTagTopGroup(s.db, { tagId: t1, pinned: true, expectedRevision: 1 })
    assert.equal(pinned.ok, true)
    if (!pinned.ok) return
    assert.equal(listTopTagGroups(s.db).some((g) => g.tagId === t1), true)

    const toSeller = updateTagKind(s.db, { tagId: t1, kind: 'seller', expectedRevision: pinned.revision })
    assert.equal(toSeller.ok, true)
    if (!toSeller.ok) return
    assert.equal(listTopTagGroups(s.db).some((g) => g.tagId === t1), false)

    // Stale revision rejected
    const stale = updateTagKind(s.db, { tagId: t1, kind: 'studio', expectedRevision: 1 })
    assert.equal(stale.ok, false)
    if (!stale.ok) assert.equal(stale.code, 'REVISION_CONFLICT')

    // Archived tag rejected
    assert.equal(archiveTag(s.db, { tagId: tArch, expectedRevision: 1 }).ok, true)
    const archEdit = updateTagKind(s.db, { tagId: tArch, kind: 'seller', expectedRevision: 2 })
    assert.equal(archEdit.ok, false)
    if (!archEdit.ok) assert.equal(archEdit.code, 'TAG_ARCHIVED')

    // Cross-kind merge (custom t2 -> seller t1) preserves target.kind ('seller')
    const merged = mergeTags(s.db, {
      targetTagId: t1,
      sourceTagId: t2,
      expectedTargetRevision: toSeller.revision,
      expectedSourceRevision: 1,
    })
    assert.equal(merged.ok, true)
    const targetKind = (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(t1) as { kind: string }).kind
    assert.equal(targetKind, 'seller')
  })

  it('B2 + Variant A+: filters by kindGroup/topGroupKey and reorders top groups driving multi-parent chip color & sort order', async () => {
    const s = await openSeededDb()
    const perf = s.tag('ActressA')
    const seller = s.tag('SellerX')
    const studio = s.tag('StudioY')
    const uniform = s.tag('Uniform')
    const drama = s.tag('Drama')
    const ol = s.tag('OL Suit')
    const general = s.tag('4K')

    assert.equal(updateTagKind(s.db, { tagId: perf, kind: 'performer', expectedRevision: 1 }).ok, true)
    assert.equal(updateTagKind(s.db, { tagId: seller, kind: 'seller', expectedRevision: 1 }).ok, true)
    assert.equal(updateTagKind(s.db, { tagId: studio, kind: 'studio', expectedRevision: 1 }).ok, true)

    // Multi-parent DAG: OL Suit -> Uniform & OL Suit -> Drama
    assert.equal(addTagParent(s.db, { tagId: ol, parentTagId: uniform, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: ol, parentTagId: drama, expectedRevision: 2 }).ok, true)

    // Pin Uniform (slot 0) then Drama (slot 1)
    assert.equal(setTagTopGroup(s.db, { tagId: uniform, pinned: true, expectedRevision: 1 }).ok, true)
    assert.equal(setTagTopGroup(s.db, { tagId: drama, pinned: true, expectedRevision: 1 }).ok, true)

    // Structural tags cannot be pinned as custom top categories
    const pinPerf = setTagTopGroup(s.db, { tagId: perf, pinned: true, expectedRevision: 2 })
    assert.equal(pinPerf.ok, false)
    if (!pinPerf.ok) assert.equal(pinPerf.code, 'INVALID_INPUT')

    // Check kindGroup filtering (B2)
    assert.deepEqual(
      listTagsInDatabase(s.db, { kindGroup: 'performer' }).tags.map((t) => t.id),
      [perf],
    )
    assert.deepEqual(
      listTagsInDatabase(s.db, { kindGroup: 'seller_studio' }).tags.map((t) => t.id).sort((a, b) => a - b),
      [seller, studio],
    )
    assert.deepEqual(
      listTagsInDatabase(s.db, { kindGroup: 'normal' }).tags.map((t) => t.id).sort((a, b) => a - b),
      [uniform, drama, ol, general],
    )

    // Check topGroupKey filtering ('cat:uniform', 'cat:drama', 'other')
    assert.deepEqual(
      listTagsInDatabase(s.db, { topGroupKey: `cat:${uniform}` }).tags.map((t) => t.id).sort((a, b) => a - b),
      [uniform, ol],
    )
    assert.deepEqual(
      listTagsInDatabase(s.db, { topGroupKey: 'other' }).tags.map((t) => t.id),
      [general],
    )

    // Bind media with general, ol, studio, perf -> MediaTagChip order follows topGroups priority
    const [m1] = s.media(1)
    s.assoc(m1!, general)
    s.assoc(m1!, ol)
    s.assoc(m1!, studio)
    s.assoc(m1!, perf)

    const beforeReorder = searchMediaInDatabase(s.db).items[0]!
    assert.deepEqual(
      beforeReorder.tags.map((t) => t.id),
      [perf, studio, ol, general],
    )
    const olChipBefore = beforeReorder.tags.find((t) => t.id === ol)!
    assert.equal(olChipBefore.topGroupKey, `cat:${uniform}`)
    assert.equal(olChipBefore.topGroupColorSlot, 0)
    assert.deepEqual(olChipBefore.topGroupNames, ['Uniform', 'Drama'])

    // Drag Drama before Uniform and before seller_studio
    const reordered = reorderTopTagGroups(s.db, {
      groupKeys: ['kind:performer', `cat:${drama}`, `cat:${uniform}`, 'kind:seller_studio'],
    })
    assert.equal(reordered.ok, true)

    const afterReorder = searchMediaInDatabase(s.db).items[0]!
    assert.deepEqual(
      afterReorder.tags.map((t) => t.id),
      [perf, ol, studio, general],
    )
    const olChipAfter = afterReorder.tags.find((t) => t.id === ol)!
    assert.equal(olChipAfter.topGroupKey, `cat:${drama}`)
    assert.equal(olChipAfter.topGroupColorSlot, 1)
    assert.deepEqual(olChipAfter.topGroupNames, ['Drama', 'Uniform'])
  })

  it('B3: backfill classifies new FC2 writer as seller and AV-Wiki maker as studio, while reusing existing active tags without mutating kind', async () => {
    const s = await openSeededDb()
    const [mFc2, mAv, mReuse] = s.media(3)
    const existingStudioAsCustom = s.tag('ExistingMaker')
    s.alias(existingStudioAsCustom, 'MakerAlias')

    // 1. FC2 backfill creates brand-new writer as 'seller' and normal tag as 'custom'
    const fc2Draft = buildBackfillDraftFromMetadata(
      s.db,
      String(mFc2!),
      {
        category: 'ok',
        reason: '',
        sourceUrl: 'https://fc2cmadb.test/1234567',
        metadata: {
          videoId: '1234567',
          title: 'FC2 Clip',
          writer: 'fc2_seller_new',
          actresses: [],
          mediaDate: '2026-10-01',
          candidateTags: ['fc2_seller_new', 'NormalTag'],
          sourceUrl: 'https://fc2cmadb.test/1234567',
          provider: 'FC2CMADB',
        },
      },
      'FC2-PPV-1234567',
      1,
    )
    assert.equal(fc2Draft.ok, true)
    assert.equal(
      fc2Draft.candidateTagPreviews.find((e) => e.rawName === 'fc2_seller_new')?.kind,
      'seller',
    )

    const fc2Applied = applyMediaBackfill(s.db, {
      mediaId: String(mFc2!),
      expectedRevision: 1,
      addTagNames: ['fc2_seller_new', 'NormalTag'],
    })
    assert.equal(fc2Applied.ok, true)
    assert.equal(
      (s.db.prepare("SELECT kind FROM tags WHERE normalized_name = 'fc2_seller_new'").get() as { kind: string }).kind,
      'seller',
    )
    assert.equal(
      (s.db.prepare("SELECT kind FROM tags WHERE normalized_name = 'normaltag'").get() as { kind: string }).kind,
      'custom',
    )

    // 2. AV-Wiki backfill creates brand-new maker as 'studio'
    const avDraft = buildBackfillDraftFromMetadata(
      s.db,
      String(mAv!),
      {
        category: 'ok',
        reason: '',
        sourceUrl: 'https://av-wiki.test/ABP-576',
        metadata: {
          videoId: 'ABP-576',
          title: 'AV Clip',
          writer: 'PrestigeStudio',
          actresses: [],
          mediaDate: '2026-10-02',
          candidateTags: ['PrestigeStudio'],
          sourceUrl: 'https://av-wiki.test/ABP-576',
          provider: 'AVWIKI',
        },
      },
      'ABP-576',
      1,
    )
    assert.equal(avDraft.ok, true)
    assert.equal(
      avDraft.candidateTagPreviews.find((e) => e.rawName === 'PrestigeStudio')?.kind,
      'studio',
    )
    const avApplied = applyMediaBackfill(s.db, {
      mediaId: String(mAv!),
      expectedRevision: 1,
      addTagNames: ['PrestigeStudio'],
    })
    assert.equal(avApplied.ok, true)
    assert.equal(
      (s.db.prepare("SELECT kind FROM tags WHERE normalized_name = 'prestigestudio'").get() as { kind: string }).kind,
      'studio',
    )

    // 3. Collision by alias with existing active 'custom' tag reuses it without mutating kind
    buildBackfillDraftFromMetadata(
      s.db,
      String(mReuse!),
      {
        category: 'ok',
        reason: '',
        sourceUrl: 'https://av-wiki.test/ABP-577',
        metadata: {
          videoId: 'ABP-577',
          title: 'Reuse Clip',
          writer: 'MakerAlias',
          actresses: [],
          mediaDate: '2026-10-03',
          candidateTags: ['MakerAlias'],
          sourceUrl: 'https://av-wiki.test/ABP-577',
          provider: 'AVWIKI',
        },
      },
      'ABP-577',
      1,
    )
    const reuseApplied = applyMediaBackfill(s.db, {
      mediaId: String(mReuse!),
      expectedRevision: 1,
      addTagNames: ['MakerAlias'],
    })
    assert.equal(reuseApplied.ok, true)
    const existingRow = s.db
      .prepare('SELECT id, kind FROM tags WHERE id = ?')
      .get(existingStudioAsCustom) as { id: number; kind: string }
    assert.equal(existingRow.kind, 'custom')
    const bound = s.db
      .prepare('SELECT tag_id FROM media_tags WHERE media_id = ?')
      .all(mReuse!) as Array<{ tag_id: number }>
    assert.deepEqual(bound.map((r) => Number(r.tag_id)), [existingStudioAsCustom])
  })

  it('B3: ingestion classifies FC2 writer as seller and AV-Wiki maker as studio during fetch -> review -> commit without mutating existing active tags', async () => {
    const s = await openSeededDb()
    s.db.prepare('UPDATE media_roots SET canonical_unc_root = ? WHERE id = ?').run('//NAS/Media', 'nas-main')
    const existingCustom = s.tag('ExistingSeller')
    const roots = [{ rootId: 'nas-main', label: 'NAS', canonicalUncRoot: '//NAS/Media', enabled: true }]
    const stagingDir = '//NAS/Media/temp'
    const files = new Map<string, Buffer>()
    const normKey = (p: string) => p.replace(/\\/g, '/')
    const memFileOps: IngestionFileOps = {
      exists: (p) => files.has(normKey(p)),
      statSize: (p) => files.get(normKey(p))?.length ?? 0,
      sha256: (p) => `sha-${files.get(normKey(p))?.toString('utf8') ?? ''}`,
      readRange: (p, offset, length) => (files.get(normKey(p)) ?? Buffer.alloc(0)).subarray(offset, offset + length),
      ensureDir: () => undefined,
      rename: (src, dest) => {
        const buf = files.get(normKey(src))
        if (!buf) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        files.set(normKey(dest), buf)
        files.delete(normKey(src))
      },
      copyFile: (src, dest) => {
        const buf = files.get(normKey(src))
        if (!buf) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        files.set(normKey(dest), Buffer.from(buf))
      },
      removeFile: (p) => {
        files.delete(normKey(p))
      },
    }

    const runScenario = async (params: {
      sourceId: string
      filename: string
      catalog: string
      provider: 'FC2CMADB' | 'AVWIKI'
      writer: string
      extraTags: string[]
    }) => {
      const tempPath = `${stagingDir}/${params.filename}`
      const content = Buffer.from(`video-bytes-${params.sourceId}`)
      files.set(tempPath, content)
      const ins = s.db
        .prepare(
          `INSERT INTO ingestion_manifests (
             source_id, temp_path, target_root_id, target_relative_path, filename, catalog_number,
             checksum_sha256, file_size, state, review_decision, created_at, updated_at
           ) VALUES (?, ?, 'nas-main', ?, ?, ?, '', ?, 'planned', 'pending', 'now', 'now')`,
        )
        .run(params.sourceId, tempPath, `2026/${params.filename}`, params.filename, params.catalog, content.length)
      const manifestId = Number(ins.lastInsertRowid)
      const lookupResult = {
        category: 'ok' as const,
        reason: '',
        sourceUrl: `https://example.test/${params.catalog}`,
        metadata: {
          videoId: params.catalog,
          title: params.catalog,
          writer: params.writer,
          actresses: [],
          mediaDate: '2026-12-01',
          candidateTags: [params.writer, ...params.extraTags],
          sourceUrl: `https://example.test/${params.catalog}`,
          provider: params.provider,
        },
      }
      const fetcher = {
        lookup: async () => lookupResult,
        lookupByText: async () => lookupResult,
      } as unknown as MetadataFetcher
      const fetched = await fetchMetadataForManifest(s.db, manifestId, fetcher)
      assert.equal(fetched.ok, true)
      const reviewed = reviewIngestionManifest(s.db, {
        manifestId,
        decision: 'approved',
        newTagNames: [params.writer, ...params.extraTags],
      })
      assert.equal(reviewed.ok, true)
      const committed = await commitIngestionManifest(s.db, {
        manifestId,
        stagingDir,
        roots,
        fileOps: memFileOps,
      })
      assert.equal(committed.ok, true, committed.message)
    }

    await runScenario({
      sourceId: 's1',
      filename: 'FC2-PPV-9000001.mp4',
      catalog: 'FC2-PPV-9000001',
      provider: 'FC2CMADB',
      writer: 'NewFc2Seller',
      extraTags: ['PlainTag'],
    })
    assert.equal(
      (s.db.prepare("SELECT kind FROM tags WHERE normalized_name = 'newfc2seller'").get() as { kind: string }).kind,
      'seller',
    )
    assert.equal(
      (s.db.prepare("SELECT kind FROM tags WHERE normalized_name = 'plaintag'").get() as { kind: string }).kind,
      'custom',
    )

    await runScenario({
      sourceId: 's2',
      filename: 'IPX-901.mp4',
      catalog: 'IPX-901',
      provider: 'AVWIKI',
      writer: 'IdeaPocketNew',
      extraTags: [],
    })
    assert.equal(
      (s.db.prepare("SELECT kind FROM tags WHERE normalized_name = 'ideapocketnew'").get() as { kind: string }).kind,
      'studio',
    )

    // Existing active 'custom' tag matched by FC2 writer must keep its 'custom' kind
    await runScenario({
      sourceId: 's3',
      filename: 'FC2-PPV-9000002.mp4',
      catalog: 'FC2-PPV-9000002',
      provider: 'FC2CMADB',
      writer: 'ExistingSeller',
      extraTags: [],
    })
    assert.equal(
      (s.db.prepare('SELECT kind FROM tags WHERE id = ?').get(existingCustom) as { kind: string }).kind,
      'custom',
    )
  })

  it('Critic regressions: requestTagDeletion/archive/merge prune top_tag_groups, archived ancestor stops descent, reorder validates input, and >5 pins balance color slots', async () => {
    const s = await openSeededDb()
    const unrefPinned = s.tag('UnrefCategory')
    const p1 = setTagTopGroup(s.db, { tagId: unrefPinned, pinned: true, expectedRevision: 1 })
    assert.equal(p1.ok, true)
    if (!p1.ok) return
    assert.equal(listTopTagGroups(s.db).some((g) => g.tagId === unrefPinned), true)

    // requestTagDeletion archives unreferenced tag AND prunes top_tag_groups so restore does not resurrect it as pinned
    const delRes = requestTagDeletion(s.db, { tagId: unrefPinned, expectedRevision: p1.revision })
    assert.equal(delRes.ok, true)
    if (!delRes.ok) return
    assert.equal(
      s.db.prepare('SELECT 1 FROM top_tag_groups WHERE tag_id = ?').get(unrefPinned),
      undefined,
    )
    const restRes = restoreTag(s.db, { tagId: unrefPinned, expectedRevision: delRes.revision })
    assert.equal(restRes.ok, true)
    assert.equal(listTopTagGroups(s.db).some((g) => g.tagId === unrefPinned), false)

    // archiveTag and mergeTags prune top_tag_groups
    const archCat = s.tag('ArchCat')
    const mergeSrc = s.tag('MergeSrcCat')
    const mergeDst = s.tag('MergeDst')
    const pArch = setTagTopGroup(s.db, { tagId: archCat, pinned: true, expectedRevision: 1 })
    const pSrc = setTagTopGroup(s.db, { tagId: mergeSrc, pinned: true, expectedRevision: 1 })
    assert.equal(pArch.ok && pSrc.ok, true)
    if (!pArch.ok || !pSrc.ok) return
    assert.equal(archiveTag(s.db, { tagId: archCat, expectedRevision: pArch.revision }).ok, true)
    assert.equal(
      s.db.prepare('SELECT 1 FROM top_tag_groups WHERE tag_id = ?').get(archCat),
      undefined,
    )
    assert.equal(
      mergeTags(s.db, {
        targetTagId: mergeDst,
        sourceTagId: mergeSrc,
        expectedTargetRevision: 1,
        expectedSourceRevision: pSrc.revision,
      }).ok,
      true,
    )
    assert.equal(
      s.db.prepare('SELECT 1 FROM top_tag_groups WHERE tag_id = ?').get(mergeSrc),
      undefined,
    )

    // reorderTopTagGroups negative cases
    const activeKeys = listTopTagGroups(s.db).map((g) => g.groupKey)
    assert.equal(reorderTopTagGroups(s.db, { groupKeys: [] }).ok, false)
    assert.equal(reorderTopTagGroups(s.db, { groupKeys: [activeKeys[0]!] }).ok, false)
    assert.equal(reorderTopTagGroups(s.db, { groupKeys: [activeKeys[0]!, activeKeys[0]!] }).ok, false)
    assert.equal(reorderTopTagGroups(s.db, { groupKeys: [...activeKeys.slice(1), 'cat:999999'] }).ok, false)

    // Archived intermediate ancestor stops top-group descent
    const rootCat = s.tag('RootCat')
    const midTag = s.tag('MidArchived')
    const leafTag = s.tag('LeafTag')
    assert.equal(addTagParent(s.db, { tagId: midTag, parentTagId: rootCat, expectedRevision: 1 }).ok, true)
    assert.equal(addTagParent(s.db, { tagId: leafTag, parentTagId: midTag, expectedRevision: 1 }).ok, true)
    assert.equal(setTagTopGroup(s.db, { tagId: rootCat, pinned: true, expectedRevision: 1 }).ok, true)
    // Before archiving midTag, leafTag belongs to cat:rootCat
    assert.equal(
      listTagsInDatabase(s.db, { topGroupKey: `cat:${rootCat}`, limit: 50 }).tags.some((t) => t.id === leafTag),
      true,
    )
    // After archiving midTag, leafTag no longer descends from rootCat
    const midRev = (s.db.prepare('SELECT revision FROM tags WHERE id = ?').get(midTag) as { revision: number }).revision
    assert.equal(archiveTag(s.db, { tagId: midTag, expectedRevision: midRev }).ok, true)
    assert.equal(
      listTagsInDatabase(s.db, { topGroupKey: `cat:${rootCat}`, limit: 50 }).tags.some((t) => t.id === leafTag),
      false,
    )

    // Pinning 7 categories balances color_slot across 0..4 instead of piling onto slot 0
    const extraIds = ['C2', 'C3', 'C4', 'C5', 'C6', 'C7'].map((n) => s.tag(n))
    for (const id of extraIds) {
      assert.equal(setTagTopGroup(s.db, { tagId: id, pinned: true, expectedRevision: 1 }).ok, true)
    }
    const catSlots = listTopTagGroups(s.db)
      .filter((g) => g.type === 'category')
      .map((g) => g.colorSlot)
    const counts = new Map<number, number>()
    for (const slot of catSlots) counts.set(slot, (counts.get(slot) ?? 0) + 1)
    assert.equal(counts.size, 5)
    assert.equal(Math.max(...counts.values()) - Math.min(...counts.values()) <= 1, true)
  })
})
