import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MIGRATIONS,
  migrateDatabase,
  openMediaLibraryDatabase,
  runDatabaseHealthChecks,
} from '../../src/db/schema.ts'

describe('Schema v10 migration (#136)', () => {
  it('upgrades a populated v9 database with pre-migrate backup and creates metadata_tag_blacklist and app_meta', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-v10-mig-'))
    const dbPath = path.join(tmpDir, 'library.sqlite3')
    try {
      const { db } = openMediaLibraryDatabase({ dbPath })
      try {
        const v9Migrations = DEFAULT_MIGRATIONS.filter((m) => m.version <= 9)
        const init = await migrateDatabase(db, { dbPath, migrations: v9Migrations })
        assert.equal(init.currentVersion, 9)

        db.exec(`
          INSERT INTO tags (id, name, normalized_name, kind, created_at, updated_at, revision)
          VALUES (1, 'ExistingTag', 'existingtag', 'custom', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 1);
        `)

        const upgraded = await migrateDatabase(db, { dbPath })
        assert.equal(upgraded.previousVersion, 9)
        assert.equal(upgraded.currentVersion, CURRENT_SCHEMA_VERSION)
        assert.equal(CURRENT_SCHEMA_VERSION, 10)
        assert.ok(upgraded.preUpgradeBackupPath && fs.existsSync(upgraded.preUpgradeBackupPath))
        assert.ok(path.basename(upgraded.preUpgradeBackupPath!).startsWith('pre-migrate-v9-to-v10-'))
        assert.equal(upgraded.health.ok, true)

        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('metadata_tag_blacklist', 'app_meta') ORDER BY name")
          .all() as Array<{ name: string }>
        assert.deepEqual(tables.map((t) => t.name), ['app_meta', 'metadata_tag_blacklist'])

        // Existing data preserved
        assert.equal((db.prepare('SELECT COUNT(*) AS c FROM tags').get() as { c: number }).c, 1)

        // Uniqueness enforced on normalized_name
        db.prepare('INSERT INTO metadata_tag_blacklist (raw_name, normalized_name, created_at) VALUES (?, ?, ?)')
          .run('SpamTag', 'spamtag', '2026-12-19T00:00:00Z')
        assert.throws(() => {
          db.prepare('INSERT INTO metadata_tag_blacklist (raw_name, normalized_name, created_at) VALUES (?, ?, ?)')
            .run('SPAMTAG', 'spamtag', '2026-12-19T00:00:01Z')
        })

        // app_meta PK uniqueness
        db.prepare('INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)')
          .run('legacy_blacklist_imported_value', 'spamtag', '2026-12-19T00:00:00Z')

        assert.equal(runDatabaseHealthChecks(db).ok, true)
      } finally {
        db.close()
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
