import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { APP_VERSION } from '../../src/version.ts'
import {
  collectDatabaseTableCounts,
  createDatabaseBackup,
  OWNED_DATABASE_TABLES,
  restoreDatabaseFromBackup,
} from '../../src/db/backup.ts'
import {
  assertSqliteIdentifier,
  getTableColumns,
  hasColumn,
  hasTable,
  listUserTables,
} from '../../src/db/introspect.ts'
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MIGRATIONS,
  getCurrentSchemaVersion,
  migrateDatabase,
  openMediaLibraryDatabase,
  resolveLocalDatabasePath,
  runDatabaseHealthChecks,
  V1_SCHEMA_MIGRATION,
  type SchemaMigration,
} from '../../src/db/schema.ts'

describe('Local SQLite Schema, Migration Runner & Backup/Restore (Issue #3 B1, B2, B7)', () => {
  let tempRoot: string

  before(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'dsh-media-db-test-'))
  })

  after(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('B1: enforces local DSH_HOME database path and rejects SMB/UNC paths or plugin bundle paths', () => {
    const mockDshHome = path.join(tempRoot, 'dsh-home')
    const mockPluginDir = path.join(tempRoot, 'plugin-bundle')

    const defaultResolved = resolveLocalDatabasePath({
      dshHome: mockDshHome,
      pluginPackageDir: mockPluginDir,
    })
    assert.equal(defaultResolved, path.join(mockDshHome, 'media-library', 'library.sqlite3'))

    // Reject Windows UNC and POSIX network share paths
    assert.throws(
      () => resolveLocalDatabasePath({ dbPath: '\\\\SynologyNAS\\Media\\library.sqlite3' }),
      /never on an SMB\/UNC share/,
    )
    assert.throws(
      () => resolveLocalDatabasePath({ dbPath: '//SynologyNAS/Media/library.sqlite3' }),
      /never on an SMB\/UNC share/,
    )
    assert.throws(
      () => resolveLocalDatabasePath({ dshHome: '\\\\SynologyNAS\\dsh-home' }),
      /never on an SMB\/UNC share/,
    )

    // Reject path inside plugin package directory
    assert.throws(
      () =>
        resolveLocalDatabasePath({
          dbPath: path.join(mockPluginDir, 'data', 'library.sqlite3'),
          pluginPackageDir: mockPluginDir,
        }),
      /must not be stored inside the plugin package directory/,
    )
  })

  it('B1 & B2: initializes current schema with foreign keys enabled, indexes created, and health checks passing', async () => {
    const dbPath = path.join(tempRoot, 'v1-init', 'library.sqlite3')
    const { db } = openMediaLibraryDatabase({ dbPath })
    try {
      const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }
      assert.equal(fkRow.foreign_keys, 1)

      const res1 = await migrateDatabase(db, { dbPath })
      assert.equal(res1.previousVersion, 0)
      assert.equal(res1.currentVersion, CURRENT_SCHEMA_VERSION)
      assert.deepEqual(res1.appliedVersions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
      assert.equal(res1.preUpgradeBackupPath, null)
      assert.equal(res1.health.ok, true)

      // Re-running migrateDatabase is a no-op
      const res2 = await migrateDatabase(db, { dbPath })
      assert.equal(res2.previousVersion, CURRENT_SCHEMA_VERSION)
      assert.equal(res2.currentVersion, CURRENT_SCHEMA_VERSION)
      assert.deepEqual(res2.appliedVersions, [])

      // Enforce ON DELETE RESTRICT on tags referenced by media_tags
      db.exec(`
        INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
        VALUES ('nas-main', 'NAS', '\\\\NAS\\Media', 1, '2026-11-15T00:00:00Z');
        INSERT INTO media_files (id, root_id, relative_path, filename, extension, status, revision)
        VALUES (1, 'nas-main', '2026\\a.mkv', 'a.mkv', 'mkv', 'indexed', 1);
        INSERT INTO tags (id, name, normalized_name, kind, created_at, updated_at, revision)
        VALUES (10, 'Tag A', 'tag a', 'custom', '2026-11-15T00:00:00Z', '2026-11-15T00:00:00Z', 1);
        INSERT INTO media_tags (media_id, tag_id, source, created_at)
        VALUES (1, 10, 'manual', '2026-11-15T00:00:00Z');
      `)

      assert.throws(() => {
        db.exec('DELETE FROM tags WHERE id = 10;')
      }, /FOREIGN KEY constraint failed/)

      // Enforce self-loop check on tag_parents
      assert.throws(() => {
        db.exec('INSERT INTO tag_parents (tag_id, parent_tag_id) VALUES (10, 10);')
      }, /CHECK constraint failed/)
    } finally {
      db.close()
    }
  })

  it('B2: creates a pre-upgrade backup via SQLite backup API and rolls back failed migrations cleanly', async () => {
    const dbPath = path.join(tempRoot, 'v2-upgrade', 'library.sqlite3')
    const backupDir = path.join(tempRoot, 'v2-upgrade', 'backups')
    const { db } = openMediaLibraryDatabase({ dbPath })

    try {
      await migrateDatabase(db, { dbPath, backupDir, migrations: [V1_SCHEMA_MIGRATION] })
      db.exec(`
        INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
        VALUES ('nas-main', 'NAS', '\\\\NAS\\Media', 1, '2026-11-15T00:00:00Z');
      `)

      // Simulate a failing v2 migration
      const failingV2: SchemaMigration = {
        version: 2,
        description: 'Failing v2 migration test',
        up(conn) {
          conn.exec('CREATE TABLE temp_v2_table (id INTEGER PRIMARY KEY);')
          throw new Error('Simulated v2 migration failure')
        },
      }

      await assert.rejects(
        () =>
          migrateDatabase(db, {
            dbPath,
            backupDir,
            migrations: [V1_SCHEMA_MIGRATION, failingV2],
          }),
        /Simulated v2 migration failure/,
      )

      // Schema version must remain 1, temp_v2_table must be rolled back, and existing data intact
      assert.equal(getCurrentSchemaVersion(db), 1)
      const tableExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'temp_v2_table'")
        .get()
      assert.equal(tableExists, undefined)

      // Now run a valid v2 migration and verify preUpgradeBackupPath was created
      const validV2: SchemaMigration = {
        version: 2,
        description: 'Valid v2 migration test',
        up(conn) {
          conn.exec('ALTER TABLE media_files ADD COLUMN custom_note TEXT;')
        },
      }
      const upgradeRes = await migrateDatabase(db, {
        dbPath,
        backupDir,
        migrations: [V1_SCHEMA_MIGRATION, validV2],
      })
      assert.equal(upgradeRes.previousVersion, 1)
      assert.equal(upgradeRes.currentVersion, 2)
      assert.deepEqual(upgradeRes.appliedVersions, [2])
      assert.ok(upgradeRes.preUpgradeBackupPath && existsSync(upgradeRes.preUpgradeBackupPath))
    } finally {
      db.close()
    }
  })

  it('B4: upgrades a populated v1 database without losing associations, text, sequence or FK enforcement', async () => {
    const dbPath = path.join(tempRoot, 'status-upgrade', 'library.sqlite3')
    const { db } = openMediaLibraryDatabase({ dbPath })
    try {
      await migrateDatabase(db, { dbPath, migrations: [V1_SCHEMA_MIGRATION] })
      db.exec(`
        INSERT INTO media_roots VALUES ('nas-main', 'NAS', '\\\\NAS\\Media', 1, '2026-11-15');
        INSERT INTO media_files(id, root_id, relative_path, filename, extension, status)
          VALUES (1, 'nas-main', 'a.mkv', 'a.mkv', 'mkv', 'offline'),
                 (99, 'nas-main', 'deleted.mkv', 'deleted.mkv', 'mkv', 'indexed');
        DELETE FROM media_files WHERE id = 99;
        INSERT INTO tags(id, name, normalized_name, created_at, updated_at) VALUES (1, 'A', 'a', 'now', 'now');
        INSERT INTO media_tags(media_id, tag_id, created_at) VALUES (1, 1, 'now');
        INSERT INTO media_text_fields(media_id, field_name, field_value) VALUES (1, 'title', 'Preserve me');
      `)
      const snapshot = () => ['media_files', 'media_tags', 'media_text_fields'].map(table => db.prepare(`SELECT * FROM ${table}`).all())
      const before = snapshot()
      const failedUpgrade: SchemaMigration = {
        ...DEFAULT_MIGRATIONS[1]!,
        up(conn) {
          DEFAULT_MIGRATIONS[1]!.up(conn)
          throw new Error('fail after rebuild')
        },
      }
      await assert.rejects(migrateDatabase(db, { dbPath, migrations: [V1_SCHEMA_MIGRATION, failedUpgrade] }), /fail after rebuild/)
      assert.equal(getCurrentSchemaVersion(db), 1)
      assert.deepEqual(snapshot(), before)
      assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1)
      const migrated = await migrateDatabase(db, { dbPath })
      assert.ok(migrated.preUpgradeBackupPath && existsSync(migrated.preUpgradeBackupPath))
      assert.deepEqual(snapshot(), before)
      for (const status of ['unmapped', 'permission_denied', 'indexed', 'missing', 'offline']) {
        db.prepare('UPDATE media_files SET status = ? WHERE id = 1').run(status)
      }
      assert.throws(() => db.exec("UPDATE media_files SET status = 'invalid'"), /CHECK constraint failed/)
      assert.throws(() => db.exec('DELETE FROM media_roots'), /FOREIGN KEY constraint failed/)
      const inserted = db.prepare("INSERT INTO media_files(root_id, relative_path, filename, extension) VALUES ('nas-main', 'b.mkv', 'b.mkv', 'mkv')").run()
      assert.equal(Number(inserted.lastInsertRowid), 100)
      assert.equal(runDatabaseHealthChecks(db).ok, true)
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_media_files_keyset_order'").get())
    } finally {
      db.close()
    }
  })

  it('B7: backs up a database via node:sqlite backup() and restores into an empty directory with identical counts', async () => {
    const sourceDbPath = path.join(tempRoot, 'v1-init', 'library.sqlite3')
    const backupFilePath = path.join(tempRoot, 'backups', 'manual-snapshot.sqlite3')
    const restoredDbPath = path.join(tempRoot, 'restored-empty-dir', 'library.sqlite3')

    const backupRes = await createDatabaseBackup(sourceDbPath, backupFilePath)
    assert.equal(backupRes.health.ok, true)
    assert.equal(backupRes.counts.mediaRoots, 1)
    assert.equal(backupRes.counts.mediaFiles, 1)
    assert.equal(backupRes.counts.tags, 1)
    assert.equal(backupRes.counts.mediaTags, 1)

    const restoreRes = await restoreDatabaseFromBackup(backupFilePath, restoredDbPath)
    assert.equal(restoreRes.health.ok, true)
    assert.equal(restoreRes.countsMatch, true)
    assert.deepEqual(restoreRes.restoredCounts, backupRes.counts)

    const { db: restoredDb } = openMediaLibraryDatabase({ dbPath: restoredDbPath })
    try {
      assert.equal(runDatabaseHealthChecks(restoredDb).ok, true)
      assert.deepEqual(collectDatabaseTableCounts(restoredDb), backupRes.counts)
    } finally {
      restoredDb.close()
    }
  })

  it('Issue #27 B1 & B2: published migrations V1..V7 remain immutable and APP_VERSION matches package manifests', () => {
    const expectedHashes: Record<number, string> = {
      1: '88d19ad6613c7e8182c32680e42abe25976bcaf49308a2a9e0adb3d7d45c04ed',
      2: '1faa6fccd4720f365f999827ccc2d6e3a80a2dc0abc504542a6d1245223d98b2',
      3: '9220bf0811f381fe8dd71e2f0515b4eb9d9a22b9c49c4c10018eca69a1ba1046',
      4: 'ebd135f093a768ca92893dbb60fcd5d8113bf43e1e5657f336f3824878f5ba1c',
      5: '7a1ee33c70a58c78caa7b3770e652183e5a34bc832bac79b3102975a0ecaef89',
      6: '3fb62b0101b77b98256a2e4ee0749b0c55e740985859af2635baaaab14269e43',
      7: '36162128c78afe0576e86509e0c4bd75aa38bc979c71887f54179dda48d6ca2b',
    }
    for (const [verStr, expected] of Object.entries(expectedHashes)) {
      const version = Number(verStr)
      const migration = DEFAULT_MIGRATIONS.find(m => m.version === version)
      assert.ok(migration, `Expected published migration V${version} to exist`)
      const actual = crypto
        .createHash('sha256')
        .update(`${migration.version}|${migration.description}|${Boolean(migration.rebuildsReferencedTables)}|${migration.up.toString()}`)
        .digest('hex')
      assert.equal(actual, expected, `Published migration V${version} was modified! Add a new migration instead of mutating V${version}.`)
    }

    const repoRoot = path.resolve(import.meta.dirname, '..', '..')
    const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }
    const bundlePkg = JSON.parse(readFileSync(path.join(repoRoot, 'bundle', 'package.json'), 'utf8')) as { version: string }
    assert.equal(APP_VERSION, rootPkg.version)
    assert.equal(APP_VERSION, bundlePkg.version)
  })

  it('Issue #84: migrates v7 mixed \\ and / paths to canonical / with pre-upgrade backup and preserves tags/text fields', async () => {
    const dbPath = path.join(tempRoot, 'v7-to-v8', 'library.sqlite3')
    const backupDir = path.join(tempRoot, 'v7-to-v8', 'backups')
    const { db } = openMediaLibraryDatabase({ dbPath })
    try {
      await migrateDatabase(db, {
        dbPath,
        backupDir,
        migrations: DEFAULT_MIGRATIONS.filter(m => m.version <= 7),
      })
      assert.equal(getCurrentSchemaVersion(db), 7)

      db.exec(`
        INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
        VALUES
          ('nas-main', 'NAS Main', '\\\\SynologyNAS\\Media\\', 1, '2026-11-15T00:00:00Z'),
          ('nas-dup', 'NAS Dup', '\\\\SynologyNAS\\\\MediaDup\\\\', 1, '2026-11-15T00:00:00Z'),
          ('nas-ext', 'NAS Ext', '\\\\?\\UNC\\ArchiveNAS\\Share\\Sub\\', 1, '2026-11-15T00:00:00Z');

        INSERT INTO media_files (id, root_id, relative_path, filename, extension, status, revision)
        VALUES
          (1, 'nas-main', '2026\\11\\clip-a.mp4', 'clip-a.mp4', 'mp4', 'indexed', 1),
          (2, 'nas-main', '2026/12/clip-b.mkv', 'clip-b.mkv', 'mkv', 'indexed', 1),
          (3, 'nas-ext', 'Mixed\\Sub/Dir\\clip-c.mp4', 'clip-c.mp4', 'mp4', 'indexed', 1);

        INSERT INTO tags (id, name, normalized_name, kind, created_at, updated_at, revision)
        VALUES (10, 'KeepTag', 'keeptag', 'custom', '2026-11-15T00:00:00Z', '2026-11-15T00:00:00Z', 1);
        INSERT INTO media_tags (media_id, tag_id, source, created_at)
        VALUES (1, 10, 'manual', '2026-11-15T00:00:00Z');
        INSERT INTO media_text_fields (media_id, field_name, field_value)
        VALUES (1, 'Note', 'Preserve backslash \\ inside text field');

        INSERT INTO ingestion_manifests (
          source_id, temp_path, target_root_id, target_relative_path, filename,
          checksum_sha256, file_size, state, review_decision, created_at, updated_at
        ) VALUES (
          'staging:ingested/2026/11/pending.mp4:100',
          '\\\\SynologyNAS\\Media\\temp\\sub\\pending.mp4',
          'nas-main',
          'ingested\\2026\\11\\pending.mp4',
          'pending.mp4',
          'abc123',
          100,
          'reviewed',
          'approved',
          '2026-11-15T00:00:00Z',
          '2026-11-15T00:00:00Z'
        );
      `)

      const upgrade = await migrateDatabase(db, {
        dbPath,
        backupDir,
        migrations: DEFAULT_MIGRATIONS.filter(m => m.version <= 8),
      })
      assert.equal(upgrade.previousVersion, 7)
      assert.equal(upgrade.currentVersion, 8)
      assert.deepEqual(upgrade.appliedVersions, [8])
      assert.equal(upgrade.health.ok, true)
      assert.ok(upgrade.preUpgradeBackupPath && existsSync(upgrade.preUpgradeBackupPath))
      assert.match(path.basename(upgrade.preUpgradeBackupPath), /^pre-migrate-v7-to-v8-/)

      const roots = (
        db
          .prepare('SELECT id, canonical_unc_root FROM media_roots ORDER BY id ASC')
          .all() as Array<{ id: string; canonical_unc_root: string }>
      ).map(r => ({ ...r }))
      assert.deepEqual(roots, [
        { id: 'nas-dup', canonical_unc_root: '//SynologyNAS/MediaDup' },
        { id: 'nas-ext', canonical_unc_root: '//ArchiveNAS/Share/Sub' },
        { id: 'nas-main', canonical_unc_root: '//SynologyNAS/Media' },
      ])

      const files = (
        db
          .prepare('SELECT id, relative_path FROM media_files ORDER BY id ASC')
          .all() as Array<{ id: number; relative_path: string }>
      ).map(r => ({ ...r }))
      assert.deepEqual(files, [
        { id: 1, relative_path: '2026/11/clip-a.mp4' },
        { id: 2, relative_path: '2026/12/clip-b.mkv' },
        { id: 3, relative_path: 'Mixed/Sub/Dir/clip-c.mp4' },
      ])

      const manifest = {
        ...(db
          .prepare('SELECT temp_path, target_relative_path FROM ingestion_manifests LIMIT 1')
          .get() as { temp_path: string; target_relative_path: string }),
      }
      assert.deepEqual(manifest, {
        temp_path: '//SynologyNAS/Media/temp/sub/pending.mp4',
        target_relative_path: 'ingested/2026/11/pending.mp4',
      })

      // Tags and text fields remain untouched (including literal backslashes inside text values)
      const tagLink = db.prepare('SELECT media_id, tag_id FROM media_tags').all()
      assert.equal(tagLink.length, 1)
      const textField = db.prepare('SELECT field_value FROM media_text_fields WHERE media_id = 1').get() as {
        field_value: string
      }
      assert.equal(textField.field_value, 'Preserve backslash \\ inside text field')
    } finally {
      db.close()
    }
  })

  it('Issue #84: aborts and rolls back v7 -> v8 when media_files has colliding \\ and / paths under the same root_id', async () => {
    const dbPath = path.join(tempRoot, 'v7-to-v8-collision', 'library.sqlite3')
    const backupDir = path.join(tempRoot, 'v7-to-v8-collision', 'backups')
    const { db } = openMediaLibraryDatabase({ dbPath })
    try {
      await migrateDatabase(db, {
        dbPath,
        backupDir,
        migrations: DEFAULT_MIGRATIONS.filter(m => m.version <= 7),
      })

      db.exec(`
        INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
        VALUES ('nas-main', 'NAS Main', '\\\\SynologyNAS\\Media', 1, '2026-11-15T00:00:00Z');
        INSERT INTO media_files (id, root_id, relative_path, filename, extension, status, revision)
        VALUES
          (1, 'nas-main', 'a\\b.mp4', 'b.mp4', 'mp4', 'indexed', 1),
          (2, 'nas-main', 'a/b.mp4', 'b.mp4', 'mp4', 'indexed', 1);
      `)

      await assert.rejects(
        () => migrateDatabase(db, { dbPath, backupDir }),
        /\(nas-main, a\/b\.mp4\)/,
      )

      // Rolled back cleanly to v7 with original rows intact
      assert.equal(getCurrentSchemaVersion(db), 7)
      const rootRow = db.prepare("SELECT canonical_unc_root FROM media_roots WHERE id = 'nas-main'").get() as {
        canonical_unc_root: string
      }
      assert.equal(rootRow.canonical_unc_root, '\\\\SynologyNAS\\Media')
      const files = (
        db
          .prepare('SELECT id, relative_path FROM media_files ORDER BY id ASC')
          .all() as Array<{ id: number; relative_path: string }>
      ).map(r => ({ ...r }))
      assert.deepEqual(files, [
        { id: 1, relative_path: 'a\\b.mp4' },
        { id: 2, relative_path: 'a/b.mp4' },
      ])
    } finally {
      db.close()
    }
  })

  it('Issue #146 B3: backup table counts cover 100% of migrated user tables (V1-V10) and preserve V3-V10 rows on restore', async () => {
    const sourceDbPath = path.join(tempRoot, 'v10-full-coverage', 'library.sqlite3')
    const backupFilePath = path.join(tempRoot, 'v10-full-coverage', 'snapshot.sqlite3')
    const restoredDbPath = path.join(tempRoot, 'v10-full-coverage', 'restored.sqlite3')
    const { db } = openMediaLibraryDatabase({ dbPath: sourceDbPath })
    try {
      await migrateDatabase(db, { dbPath: sourceDbPath })

      const userTables = listUserTables(db)
      const trackedTables = [...Object.values(OWNED_DATABASE_TABLES)].sort()
      assert.deepEqual(
        trackedTables,
        userTables,
        `OWNED_DATABASE_TABLES must match migrated user tables 1:1`,
      )
      assert.equal(hasTable(db, 'metadata_tag_blacklist'), true)
      assert.equal(hasTable(db, 'nonexistent_table'), false)
      assert.equal(hasColumn(db, 'tags', 'archived_at'), true)
      assert.equal(getTableColumns(db, 'app_meta').has('value'), true)
      assert.throws(() => assertSqliteIdentifier('tags; DROP TABLE tags'), /Invalid SQLite identifier/)

      const countsBeforeSeed = collectDatabaseTableCounts(db)
      assert.equal(
        Object.keys(countsBeforeSeed).length,
        userTables.length,
        `collectDatabaseTableCounts tracks ${Object.keys(countsBeforeSeed).length} tables, but schema has ${userTables.length} user tables: ${userTables.join(', ')}`,
      )

      // Seed rows across V3-V10 tables and verify backup + restore preserves exact counts.
      db.exec(`
        INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
        VALUES ('nas-main', 'NAS', '//NAS/Media', 1, '2026-12-01T00:00:00Z');
        INSERT INTO media_files (id, root_id, relative_path, filename, extension, status, revision)
        VALUES (1, 'nas-main', '2026/a.mp4', 'a.mp4', '.mp4', 'indexed', 1);
        INSERT INTO tags (id, name, normalized_name, kind, created_at, updated_at, revision)
        VALUES (10, 'ActressA', 'actressa', 'performer', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', 1);
        INSERT INTO mutation_log (ts, action, payload_json, result)
        VALUES ('2026-12-01T00:00:00Z', 'tag.create', '{}', 'success');
        INSERT INTO ingestion_manifests (
          id, source_id, temp_path, target_root_id, target_relative_path, filename,
          checksum_sha256, file_size, state, review_decision, created_at, updated_at
        ) VALUES (
          1, 'src-1', '//NAS/Media/tmp/a.mp4', 'nas-main', '2026/a.mp4', 'a.mp4',
          'sha256', 123, 'planned', 'pending', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'
        );
        INSERT INTO ingestion_tasks (target_key, op, status, message, started_at)
        VALUES ('manifest:1', 'fetch', 'succeeded', 'ok', '2026-12-01T00:00:00Z');
        INSERT INTO performer_aliases (normalized_name, raw_alias, tag_id, policy, note, created_at, updated_at)
        VALUES ('actressa', 'ActressA', 10, 'auto', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
        INSERT INTO performer_review_queue (
          manifest_id, media_id, raw_name, normalized_name, reason, status, created_at, updated_at
        ) VALUES (
          1, NULL, 'UnknownActress', 'unknownactress', 'unknown', 'pending', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'
        );
        INSERT INTO metadata_tag_blacklist (raw_name, normalized_name, created_at)
        VALUES ('SpamTag', 'spamtag', '2026-12-01T00:00:00Z');
        INSERT INTO app_meta (key, value, updated_at)
        VALUES ('k1', 'v1', '2026-12-01T00:00:00Z');
      `)

      const backupRes = await createDatabaseBackup(db, backupFilePath)
      assert.equal(backupRes.health.ok, true)
      const countsRecord = backupRes.counts as unknown as Record<string, number>
      assert.equal(countsRecord.mutationLog, 1)
      assert.equal(countsRecord.ingestionManifests, 1)
      assert.equal(countsRecord.ingestionTasks, 1)
      assert.equal(countsRecord.performerAliases, 1)
      assert.equal(countsRecord.performerReviewQueue, 1)
      assert.equal(countsRecord.topTagGroups, 2)
      assert.equal(countsRecord.metadataTagBlacklist, 1)
      assert.equal(countsRecord.appMeta, 1)

      const restoreRes = await restoreDatabaseFromBackup(backupFilePath, restoredDbPath)
      assert.equal(restoreRes.health.ok, true)
      assert.equal(restoreRes.countsMatch, true)
      assert.deepEqual(restoreRes.restoredCounts, backupRes.counts)
    } finally {
      db.close()
    }
  })
})
