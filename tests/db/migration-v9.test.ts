import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  DEFAULT_MIGRATIONS,
  migrateDatabase,
  openMediaLibraryDatabase,
  runDatabaseHealthChecks,
} from '../../src/db/schema.ts'

describe('Schema v9 migration (M5-B #126 B1)', () => {
  it('upgrades a populated v8 database with automatic pre-migrate backup, preserves all FKs/rows, enables seller kind, and seeds top_tag_groups', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v9-mig-'))
    const dbPath = path.join(tmpDir, 'library.sqlite3')
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        const v8Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 8)
        const init = await migrateDatabase(db, { dbPath, migrations: v8Migrations })
        assert.equal(init.currentVersion, 8)

        // Seed populated parent & child tables referencing `tags`
        db.exec(`
          INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
          VALUES ('nas-main', 'NAS', '//NAS/Media', 1, '2026-12-01T00:00:00Z');

          INSERT INTO media_files (id, root_id, relative_path, filename, extension, media_date)
          VALUES (1, 'nas-main', '2026/clip.mp4', 'clip.mp4', 'mp4', '2026-12-01');

          INSERT INTO tags (id, name, normalized_name, is_category, kind, created_at, updated_at, revision)
          VALUES
            (10, 'LegacyCat', 'legacycat', 1, 'custom', 'now', 'now', 1),
            (11, 'PerformerOne', 'performerone', 0, 'performer', 'now', 'now', 2),
            (12, 'MergedSource', 'mergedsource', 0, 'custom', 'now', 'now', 3);

          UPDATE tags SET archived_at = '2026-12-02T00:00:00Z', merged_into_id = 11 WHERE id = 12;

          INSERT INTO tag_aliases (tag_id, alias, normalized_alias) VALUES (11, 'PerfAlias', 'perfalias');
          INSERT INTO tag_parents (tag_id, parent_tag_id) VALUES (11, 10);
          INSERT INTO media_tags (media_id, tag_id, source, created_at) VALUES (1, 11, 'manual', 'now');
          INSERT INTO legacy_ids (source_type, source_id, entity_type, entity_id) VALUES ('tagstudio', '100', 'tag', 10);
          INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
          VALUES ('perfalias', 'PerfAlias', 11, 'auto', 'seeded', 'now', 'now');
          INSERT INTO performer_review_queue (media_id, raw_name, normalized_name, reason, status, resolved_tag_id, created_at, updated_at)
          VALUES (1, 'PerfAlias', 'perfalias', 'unknown', 'resolved', 11, 'now', 'now');
        `)

        // On v8, 'seller' MUST be rejected by CHECK constraint
        assert.throws(() => {
          db.prepare(
            `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at) VALUES ('S', 's', 'seller', 'now', 'now')`,
          ).run()
        })

        // Run v8 -> v9 migration
        const v9Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 9)
        const upgraded = await migrateDatabase(db, { dbPath, migrations: v9Migrations })
        assert.equal(upgraded.previousVersion, 8)
        assert.equal(upgraded.currentVersion, 9)
        assert.ok(upgraded.preUpgradeBackupPath && fs.existsSync(upgraded.preUpgradeBackupPath))
        assert.ok(path.basename(upgraded.preUpgradeBackupPath!).startsWith('pre-migrate-v8-to-v9-'))
        assert.equal(upgraded.health.ok, true)

        // Verify sqlite_master has clean `tags` DDL (no lingering `tags_v9`)
        const ddl = (
          db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tags'").get() as {
            sql: string
          }
        ).sql
        assert.ok(ddl.includes("'seller'"))
        assert.equal(ddl.includes('tags_v9'), false)

        // Verify all rows & FKs preserved
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM tags').get() as { c: number }).c, 3)
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM tag_aliases').get() as { c: number }).c, 1)
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM tag_parents').get() as { c: number }).c, 1)
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM media_tags').get() as { c: number }).c, 1)
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM legacy_ids').get() as { c: number }).c, 1)
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM performer_aliases').get() as { c: number }).c, 1)
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM performer_review_queue').get() as { c: number }).c, 1)

        // Verify AUTOINCREMENT sequence preserved (> 12) and 'seller' insert succeeds
        const sellerInsert = db
          .prepare(
            `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at) VALUES ('FC2Seller', 'fc2seller', 'seller', 'now', 'now')`,
          )
          .run()
        assert.ok(Number(sellerInsert.lastInsertRowid) > 12)

        // Invalid kind still rejected by CHECK constraint
        assert.throws(() => {
          db.prepare(
            `INSERT INTO tags (name, normalized_name, kind, created_at, updated_at) VALUES ('Bad', 'bad', 'invalid_kind', 'now', 'now')`,
          ).run()
        })

        // Verify top_tag_groups seeded with the 2 structural groups only (legacy is_category not blindly pinned)
        const groups = (
          db
            .prepare('SELECT group_key, position, tag_id FROM top_tag_groups ORDER BY position ASC')
            .all() as Array<{ group_key: string; position: number; tag_id: number | null }>
        ).map((r) => ({ ...r }))
        assert.deepEqual(groups, [
          { group_key: 'kind:performer', position: 0, tag_id: null },
          { group_key: 'kind:seller_studio', position: 1, tag_id: null },
        ])

        const health = runDatabaseHealthChecks(db)
        assert.equal(health.ok, true)
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
