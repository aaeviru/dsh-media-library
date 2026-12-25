import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { MAX_TAG_RULE_ENTRY_LENGTH } from '../../src/domain/metadata-tag-rules.ts'
import {
  DEFAULT_MIGRATIONS,
  migrateDatabase,
  openMediaLibraryDatabase,
} from '../../src/db/schema.ts'
import {
  MetadataFetcher,
} from '../../src/ingestion/index.ts'
import {
  addTagBlacklistEntries,
  archiveAndBlacklistTag,
  clearTagBlacklist,
  listTagBlacklist,
  readDegradedTagBlacklist,
  removeTagBlacklistEntry,
  resolveEffectiveMetadataTagRules,
  syncLegacyConfigBlacklist,
} from '../../src/mutations/tag-blacklist.ts'
import { MediaLibrarySpikeService } from '../../src/spike-service.ts'

function makeCmadbHtml(videoId: string, title: string, tags: readonly string[]): string {
  const payload = {
    component: 'Articles/Show',
    version: 'v-bl-1',
    props: {
      article: {
        video_id: videoId,
        title,
        writer: { name: 'SellerA' },
        release_date: '2025-11-18',
        tags: tags.map((name) => ({ name })),
        actresses: [],
      },
    },
  }
  return `<!doctype html><html><body><script data-page="app" type="application/json">${JSON.stringify(payload)}</script></body></html>`
}

describe('SQLite metadata_tag_blacklist storage & RPC service (#136)', () => {
  it('supports atomic add/dedupe/validate, list, remove by id/rawName, and clear with mutation_log audit', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-blacklist-crud-'))
    const dbPath = path.join(tmpDir, 'library.sqlite3')
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        await migrateDatabase(db, { dbPath })

        // Reject empty and oversized entries
        const emptyRes = addTagBlacklistEntries(db, ['  ,  ; '])
        assert.equal(emptyRes.ok, false)
        assert.equal(emptyRes.code, 'INVALID_INPUT')

        const longRes = addTagBlacklistEntries(db, ['a'.repeat(MAX_TAG_RULE_ENTRY_LENGTH + 1)])
        assert.equal(longRes.ok, false)
        assert.equal(longRes.code, 'INVALID_INPUT')

        // Batch add with comma/newline + full-width/case dedupe
        const add1 = addTagBlacklistEntries(db, ['SpamTag, ＨＤ\nspamtag'])
        assert.equal(add1.ok, true)
        assert.equal(add1.addedCount, 2)
        assert.equal(add1.alreadyPresentCount, 0)
        assert.equal(add1.entries.length, 2)

        const add2 = addTagBlacklistEntries(db, ['ｓｐａｍｔａｇ', 'NoiseTwo'])
        assert.equal(add2.ok, true)
        assert.equal(add2.addedCount, 1)
        assert.equal(add2.alreadyPresentCount, 1)
        assert.equal(add2.entries.length, 3)

        // Remove by id
        const hdEntry = add2.entries.find((e) => e.normalizedName === 'hd')
        assert.ok(hdEntry)
        const remById = removeTagBlacklistEntry(db, { id: hdEntry!.id })
        assert.equal(remById.ok, true)
        assert.equal(remById.removedCount, 1)
        assert.equal(remById.entries.length, 2)

        // Remove by rawName (case/width insensitive)
        const remByName = removeTagBlacklistEntry(db, { rawName: 'ＮｏｉｓｅＴｗｏ' })
        assert.equal(remByName.ok, true)
        assert.equal(remByName.removedCount, 1)
        assert.equal(remByName.entries.length, 1)

        // Clear all
        const cleared = clearTagBlacklist(db)
        assert.equal(cleared.ok, true)
        assert.equal(cleared.removedCount, 1)
        assert.deepEqual(listTagBlacklist(db), [])

        const auditRows = db
          .prepare("SELECT action FROM mutation_log WHERE action LIKE 'metadata_blacklist.%' ORDER BY id ASC")
          .all() as Array<{ action: string }>
        assert.deepEqual(
          auditRows.map((r) => r.action),
          [
            'metadata_blacklist.add',
            'metadata_blacklist.add',
            'metadata_blacklist.remove',
            'metadata_blacklist.remove',
            'metadata_blacklist.clear',
          ],
        )
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('imports legacy metadataTagBlacklist once without resurrecting removed entries, and re-imports only when legacy config changes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-blacklist-legacy-'))
    const dbPath = path.join(tmpDir, 'library.sqlite3')
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        await migrateDatabase(db, { dbPath })

        const imp1 = syncLegacyConfigBlacklist(db, 'LegacyA, LegacyB')
        assert.equal(imp1.importedCount, 2)
        assert.equal(listTagBlacklist(db).length, 2)

        // Remove LegacyA from SQLite
        const rem = removeTagBlacklistEntry(db, { rawName: 'LegacyA' })
        assert.equal(rem.ok, true)
        assert.equal(listTagBlacklist(db).length, 1)

        // Re-running sync with identical legacy config MUST NOT resurrect LegacyA
        const imp2 = syncLegacyConfigBlacklist(db, 'legacyb\nLEGACYA')
        assert.equal(imp2.importedCount, 0)
        assert.deepEqual(
          listTagBlacklist(db).map((e) => e.normalizedName),
          ['legacyb'],
        )

        // Changing legacy config imports the newly added entry
        const imp3 = syncLegacyConfigBlacklist(db, 'LegacyA, LegacyB, LegacyC')
        assert.equal(imp3.importedCount, 2)
        assert.equal(listTagBlacklist(db).length, 3)
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('filters scraped tags in both fetchIngestionMetadata and fetchBackfillMetadata immediately after addTagBlacklistEntries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-blacklist-svc-'))
    const stagingDir = path.join(tmpDir, 'staging')
    fs.mkdirSync(stagingDir, { recursive: true })
    fs.writeFileSync(path.join(stagingDir, 'FC2-PPV-4512345.mp4'), 'video')

    let legacyConfig = 'LegacySpam'
    const fetcher = new MetadataFetcher({
      cmadbBaseUrl: 'https://fc2cmadb.test',
      ppvdbBaseUrl: 'https://fc2ppvdb.test',
      retries: 1,
      retryDelayMs: 0,
      requestDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.includes('/articles/4512345')) {
          return {
            status: 200,
            ok: true,
            text: async () => makeCmadbHtml('4512345', 'Blacklist Test Video', ['KeepTag', 'LegacySpam', 'LiveBlocked']),
          }
        }
        return {
          status: 404,
          ok: false,
          text: async () => 'not found',
        }
      },
    })

    const service = new MediaLibrarySpikeService({
      baseDir: tmpDir,
      configuredUncRoot: '//NAS/MediaTest',
      configuredStagingDir: stagingDir,
      configuredFc2DefaultTags: 'FC2Default',
      configuredMetadataTagBlacklist: () => legacyConfig,
      metadataFetcher: fetcher,
    })

    try {
      await service.initialize()

      // Seed one indexed media item for Backfill lookup
      const dbPath = service.getSpikeStatus().localDatabasePath
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        db.exec(`
          INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
          VALUES ('nas-main', 'NAS', '//NAS/MediaTest', 1, '2026-12-01T00:00:00Z');
          INSERT INTO media_files (id, root_id, relative_path, filename, extension, catalog_number, status, revision)
          VALUES (1, 'nas-main', '2026/FC2-PPV-4512345.mp4', 'FC2-PPV-4512345.mp4', '.mp4', 'FC2-PPV-4512345', 'indexed', 1);
        `)
      } finally {
        db.close()
      }

      // Initial list imports LegacySpam once
      const initialList = await service.listTagBlacklist()
      assert.deepEqual(initialList.map((e) => e.normalizedName), ['legacyspam'])

      // Add LiveBlocked via service RPC
      const added = await service.addTagBlacklistEntries({ names: ['LiveBlocked'] })
      assert.equal(added.ok, true)
      assert.equal(added.addedCount, 1)

      // Backfill lookup filters both LegacySpam and LiveBlocked, keeps KeepTag and FC2Default
      const bf1 = await service.fetchBackfillMetadata({ mediaId: '1' })
      assert.equal(bf1.ok, true)
      assert.deepEqual(
        bf1.candidateTagPreviews.map((c) => c.rawName),
        ['SellerA', 'KeepTag', 'FC2Default'],
      )

      // Ingestion fetch also filters both LegacySpam and LiveBlocked
      const scan = await service.scanStagingFiles()
      assert.equal(scan.ok, true)
      const ing1 = await service.fetchIngestionMetadata({ relativePath: 'FC2-PPV-4512345.mp4' })
      assert.equal(ing1.ok, true)
      assert.deepEqual(ing1.candidateTags, ['SellerA', 'KeepTag', 'FC2Default'])

      // Removing LiveBlocked restores it immediately on next fetch
      const rem = await service.removeTagBlacklistEntry({ rawName: 'liveblocked' })
      assert.equal(rem.ok, true)
      assert.equal(rem.removedCount, 1)

      const bf2 = await service.fetchBackfillMetadata({ mediaId: '1' })
      assert.equal(bf2.ok, true)
      assert.deepEqual(
        bf2.candidateTagPreviews.map((c) => c.rawName),
        ['SellerA', 'KeepTag', 'LiveBlocked', 'FC2Default'],
      )

      // Removing LegacySpam does NOT resurrect it even though legacyConfig still holds it
      const remLegacy = await service.removeTagBlacklistEntry({ rawName: 'LegacySpam' })
      assert.equal(remLegacy.ok, true)
      const bf3 = await service.fetchBackfillMetadata({ mediaId: '1' })
      assert.equal(bf3.ok, true)
      assert.ok(bf3.candidateTagPreviews.some((c) => c.rawName === 'LegacySpam'))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('returns READ_ONLY_DEGRADED for blacklist writes when database is degraded', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-blacklist-degraded-'))
    const dbPath = path.join(tmpDir, 'media-library', 'library.sqlite3')
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        await migrateDatabase(db, { dbPath, migrations: DEFAULT_MIGRATIONS.filter((m) => m.version <= 9) })
        db.exec(`
          INSERT INTO schema_versions (version, applied_at, app_version, description)
          VALUES (99, '2026-12-01T00:00:00Z', '99.0.0', 'future schema');
        `)
      } finally {
        db.close()
      }

      const service = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        configuredMetadataTagBlacklist: 'LegacyDegSpam',
      })
      const entries = await service.listTagBlacklist()
      assert.deepEqual(entries.map((e) => e.normalizedName), ['legacydegspam'])

      const addRes = await service.addTagBlacklistEntries({ names: ['Blocked'] })
      assert.equal(addRes.ok, false)
      assert.equal(addRes.code, 'READ_ONLY_DEGRADED')

      const remRes = await service.removeTagBlacklistEntry({ rawName: 'LegacyDegSpam' })
      assert.equal(remRes.ok, false)
      assert.equal(remRes.code, 'READ_ONLY_DEGRADED')

      const clearRes = await service.clearTagBlacklist()
      assert.equal(clearRes.ok, false)
      assert.equal(clearRes.code, 'READ_ONLY_DEGRADED')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('atomically archives and blacklists tags with optional detachFromMedia and rolls back on revision conflict', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-archive-bl-'))
    const dbPath = path.join(tmpDir, 'library.sqlite3')
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        await migrateDatabase(db, { dbPath })
        db.exec(`
          INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
          VALUES ('nas-main', 'NAS', '//NAS/MediaTest', 1, '2026-12-01T00:00:00Z');
          INSERT INTO media_files (id, root_id, relative_path, filename, extension, status, revision)
          VALUES
            (1, 'nas-main', 'a.mp4', 'a.mp4', '.mp4', 'indexed', 1),
            (2, 'nas-main', 'b.mp4', 'b.mp4', '.mp4', 'indexed', 3);
          INSERT INTO tags (id, name, normalized_name, kind, created_at, updated_at, revision)
          VALUES
            (10, 'DetachNoise', 'detachnoise', 'custom', 'now', 'now', 2),
            (11, 'KeepLinkNoise', 'keeplinknoise', 'custom', 'now', 'now', 1);
          INSERT INTO media_tags (media_id, tag_id, source, created_at)
          VALUES
            (1, 10, 'manual', 'now'),
            (2, 10, 'manual', 'now'),
            (1, 11, 'manual', 'now');
          INSERT INTO top_tag_groups (group_key, position, color_slot, tag_id)
          VALUES ('cat:10', 2, 1, 10);
        `)

        // Revision conflict rolls back completely (tag stays active & not blacklisted)
        const conflict = archiveAndBlacklistTag(db, {
          tagId: 10,
          expectedRevision: 99,
          detachFromMedia: true,
        })
        assert.equal(conflict.ok, false)
        assert.equal(conflict.code, 'REVISION_CONFLICT')
        assert.equal(listTagBlacklist(db).length, 0)
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE tag_id = 10').get() as { c: number }).c,
          2,
        )

        // Detach=true removes media_tags, bumps media_files.revision, removes top_tag_groups pin, archives & blacklists
        const resDetach = archiveAndBlacklistTag(db, {
          tagId: 10,
          expectedRevision: 2,
          detachFromMedia: true,
        })
        assert.equal(resDetach.ok, true)
        assert.equal(resDetach.detachedMediaCount, 2)
        assert.equal(resDetach.addedToBlacklist, true)
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE tag_id = 10').get() as { c: number }).c,
          0,
        )
        assert.equal(
          (db.prepare('SELECT revision FROM media_files WHERE id = 1').get() as { revision: number }).revision,
          2,
        )
        assert.equal(
          (db.prepare('SELECT revision FROM media_files WHERE id = 2').get() as { revision: number }).revision,
          4,
        )
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS c FROM top_tag_groups WHERE tag_id = 10').get() as { c: number }).c,
          0,
        )
        assert.ok(
          (db.prepare('SELECT archived_at FROM tags WHERE id = 10').get() as { archived_at: string | null }).archived_at,
        )

        // Detach=false preserves media_tags while archiving & blacklisting
        const resKeep = archiveAndBlacklistTag(db, {
          tagId: 11,
          expectedRevision: 1,
          detachFromMedia: false,
        })
        assert.equal(resKeep.ok, true)
        assert.equal(resKeep.detachedMediaCount, 0)
        assert.equal(resKeep.addedToBlacklist, true)
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE tag_id = 11').get() as { c: number }).c,
          1,
        )
        assert.equal(
          (db.prepare('SELECT revision FROM media_files WHERE id = 1').get() as { revision: number }).revision,
          2,
        )
        assert.deepEqual(
          listTagBlacklist(db).map((e) => e.normalizedName).sort(),
          ['detachnoise', 'keeplinknoise'],
        )
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('Issue #146 B4: propagates INTERNAL_ERROR instead of masking DB failures as INVALID_INPUT or READ_ONLY_DEGRADED', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-blacklist-err-'))
    const dbPath = path.join(tmpDir, 'library.sqlite3')
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        await migrateDatabase(db, { dbPath })
        // Trigger a genuine runMutation failure (foreign_keys disabled) without breaking input validation.
        db.exec('PRAGMA foreign_keys = OFF;')

        const addRes = addTagBlacklistEntries(db, ['ValidTag'])
        assert.equal(addRes.ok, false)
        assert.equal(addRes.code, 'INTERNAL_ERROR')

        const remRes = removeTagBlacklistEntry(db, { rawName: 'ValidTag' })
        assert.equal(remRes.ok, false)
        assert.equal(remRes.code, 'INTERNAL_ERROR')

        const clearRes = clearTagBlacklist(db)
        assert.equal(clearRes.ok, false)
        assert.equal(clearRes.code, 'INTERNAL_ERROR')
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('Issue #150 B3: readDegradedTagBlacklist and resolveEffectiveMetadataTagRules handle pre-v10 and read-only unsynced legacy configs without writing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-blacklist-helpers-'))
    const dbPath = path.join(tmpDir, 'library.sqlite3')
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        await migrateDatabase(db, { dbPath, migrations: DEFAULT_MIGRATIONS.filter((m) => m.version <= 9) })
        const preV10 = readDegradedTagBlacklist(db, 'OldNoise, ExtraNoise')
        assert.deepEqual(preV10.map((e) => e.normalizedName), ['oldnoise', 'extranoise'])
        assert.ok(preV10.every((e) => e.id < 0))

        await migrateDatabase(db, { dbPath })
        addTagBlacklistEntries(db, ['DbNoise'])

        // Read-only resolution merges SQLite + unsynced legacy without mutating DB tables
        const roEntries = readDegradedTagBlacklist(db, 'DbNoise, LegacyOnly')
        assert.deepEqual(roEntries.map((e) => e.normalizedName), ['dbnoise', 'legacyonly'])
        const roRules = resolveEffectiveMetadataTagRules(
          db,
          { fc2DefaultTags: 'FC2Def', avWikiDefaultTags: '', metadataTagBlacklist: 'LegacyOnly' },
          { readOnly: true },
        )
        assert.equal(roRules.blacklistNormalized.has('dbnoise'), true)
        assert.equal(roRules.blacklistNormalized.has('legacyonly'), true)
        assert.equal(listTagBlacklist(db).length, 1, 'readOnly resolution must not write legacy entries into SQLite')

        // Writable resolution syncs legacy into SQLite
        resolveEffectiveMetadataTagRules(
          db,
          { fc2DefaultTags: 'FC2Def', avWikiDefaultTags: '', metadataTagBlacklist: 'LegacyOnly' },
          { readOnly: false },
        )
        assert.equal(listTagBlacklist(db).length, 2)
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
