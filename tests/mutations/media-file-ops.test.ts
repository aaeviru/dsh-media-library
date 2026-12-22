import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  CURRENT_SCHEMA_VERSION,
  migrateDatabase,
  openMediaLibraryDatabase,
  runDatabaseHealthChecks,
} from '../../src/db/schema.ts';
import {
  buildSafeTrashFilename,
  defaultIngestionFileOps,
  ensureContainedDirectory,
  type IngestionFileOps,
} from '../../src/fs-safe-ops.ts';
import {
  reconcileIngestionManifests,
  startIngestionTask,
} from '../../src/ingestion/index.ts';
import {
  isDirectoryInsideOrEqualRealpath,
  moveIndexedMediaFile,
  softDeleteIndexedMediaFile,
} from '../../src/mutations/media-file-ops.ts';
import { MediaLibrarySpikeService } from '../../src/spike-service.ts';
import type { MediaRootConfig } from '../../src/types.ts';

function createMappedEnv(tmpDir: string, uncRoot = '//NAS/RealShare') {
  const nasRoot = path.join(tmpDir, 'nas-root');
  fs.mkdirSync(nasRoot, { recursive: true });
  const dbPath = path.join(tmpDir, 'library.sqlite3');
  const roots: MediaRootConfig[] = [
    { rootId: 'nas-main', label: 'NAS Main', canonicalUncRoot: uncRoot, enabled: true },
  ];
  const mapPath = (p: string): string => {
    const normalized = p.replace(/\\/g, '/');
    const normRoot = uncRoot.replace(/\\/g, '/');
    if (normalized === normRoot || normalized.startsWith(`${normRoot}/`)) {
      const rel = normalized.slice(normRoot.length).replace(/^\/+/, '');
      return rel ? path.join(nasRoot, rel) : nasRoot;
    }
    return p;
  };
  const fileOps: IngestionFileOps = {
    exists: (p) => defaultIngestionFileOps.exists(mapPath(p)),
    statSize: (p) => defaultIngestionFileOps.statSize(mapPath(p)),
    sha256: (p) => defaultIngestionFileOps.sha256(mapPath(p)),
    readRange: (p, offset, length) => defaultIngestionFileOps.readRange(mapPath(p), offset, length),
    ensureDir: (d) => defaultIngestionFileOps.ensureDir(mapPath(d)),
    rename: (src, dest) => defaultIngestionFileOps.rename(mapPath(src), mapPath(dest)),
    copyFile: (src, dest) => defaultIngestionFileOps.copyFile(mapPath(src), mapPath(dest)),
    removeFile: (p) => defaultIngestionFileOps.removeFile(mapPath(p)),
  };
  return { nasRoot, dbPath, uncRoot, roots, mapPath, fileOps };
}

function seedIndexedMedia(
  db: DatabaseSync,
  options: {
    readonly rootId?: string;
    readonly uncRoot?: string;
    readonly relativePath: string;
    readonly filename: string;
    readonly title?: string;
    readonly catalogNumber?: string;
    readonly mediaDate?: string;
    readonly status?: string;
    readonly tags?: readonly string[];
    readonly withTextField?: boolean;
    readonly withLegacyIds?: boolean;
    readonly withManifest?: boolean;
    readonly withReviewQueue?: boolean;
  },
): { readonly mediaId: number; readonly manifestId: number | null; readonly textFieldId: number | null } {
  const now = '2026-12-01T10:00:00.000Z';
  const rootId = options.rootId ?? 'nas-main';
  const uncRoot = options.uncRoot ?? '//NAS/RealShare';
  db.prepare(
    `INSERT OR IGNORE INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
     VALUES (?, 'NAS Main', ?, 1, ?)`,
  ).run(rootId, uncRoot, now);

  const ext = path.extname(options.filename).toLowerCase() || '.mp4';
  const info = db
    .prepare(
      `INSERT INTO media_files (
         root_id, relative_path, filename, extension, title, catalog_number, catalog_source,
         media_date, date_source, added_at, file_size, status, revision
       ) VALUES (?, ?, ?, ?, ?, ?, 'filename', ?, 'filename_or_path', ?, 1024, ?, 1)`,
    )
    .run(
      rootId,
      options.relativePath,
      options.filename,
      ext,
      options.title ?? 'Sample Title',
      options.catalogNumber ?? 'FC2-PPV-123456',
      options.mediaDate ?? '2026-12-01',
      now,
      options.status ?? 'indexed',
    );
  const mediaId = Number(info.lastInsertRowid);

  for (const tagName of options.tags ?? []) {
    const norm = tagName.trim().toLowerCase();
    db.prepare(
      `INSERT OR IGNORE INTO tags (name, normalized_name, kind, created_at, updated_at, revision)
       VALUES (?, ?, 'custom', ?, ?, 1)`,
    ).run(tagName, norm, now, now);
    const tagRow = db.prepare('SELECT id FROM tags WHERE normalized_name = ?').get(norm) as { id: number };
    db.prepare(
      `INSERT INTO media_tags (media_id, tag_id, source, created_at) VALUES (?, ?, 'manual', ?)`,
    ).run(mediaId, Number(tagRow.id), now);
  }

  let textFieldId: number | null = null;
  if (options.withTextField) {
    const tfInfo = db
      .prepare(
        `INSERT INTO media_text_fields (media_id, field_name, field_value, is_multiline, position)
         VALUES (?, 'Notes', 'Preserved memo', 1, 0)`,
      )
      .run(mediaId);
    textFieldId = Number(tfInfo.lastInsertRowid);
  }

  if (options.withLegacyIds) {
    db.prepare(
      `INSERT INTO legacy_ids (source_type, source_id, entity_type, entity_id)
       VALUES ('tagstudio', ?, 'entry', ?)`,
    ).run(`entry-${mediaId}`, mediaId);
    if (textFieldId !== null) {
      db.prepare(
        `INSERT INTO legacy_ids (source_type, source_id, entity_type, entity_id)
         VALUES ('tagstudio', ?, 'text_field', ?)`,
      ).run(`tf-${textFieldId}`, textFieldId);
    }
  }

  let manifestId: number | null = null;
  if (options.withManifest) {
    const mInfo = db
      .prepare(
        `INSERT INTO ingestion_manifests (
           source_id, temp_path, target_root_id, target_relative_path, filename,
           title, catalog_number, media_date, tags_json, metadata_source,
           checksum_sha256, file_size, state, review_decision, last_error,
           indexed_media_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'manual', 'deadbeef', 1024, 'indexed', 'approved', NULL, ?, ?, ?)`,
      )
      .run(
        `src-${mediaId}-${options.relativePath}`,
        `${uncRoot}\\temp\\${options.filename}`,
        rootId,
        options.relativePath,
        options.filename,
        options.title ?? 'Sample Title',
        options.catalogNumber ?? 'FC2-PPV-123456',
        options.mediaDate ?? '2026-12-01',
        mediaId,
        now,
        now,
      );
    manifestId = Number(mInfo.lastInsertRowid);
  }

  if (options.withReviewQueue) {
    db.prepare(
      `INSERT INTO performer_review_queue (
         manifest_id, media_id, raw_name, normalized_name, reason, candidate_tag_ids_json, status, created_at, updated_at
       ) VALUES (?, ?, 'Actor X', 'actor x', 'unknown', '[]', 'pending', ?, ?)`,
    ).run(manifestId, mediaId, now, now);
  }

  return { mediaId, manifestId, textFieldId };
}

describe('Indexed Media Single-File Move & Soft-Delete (Issue #83)', () => {
  it('validates move target subdirs with distinct security vs syntax error codes via moveIndexedMediaFile', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-move-val-'));
    try {
      const { dbPath, uncRoot, roots, fileOps } = createMappedEnv(tmpDir);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath, appVersion: '0.7.12' });
        const seeded = seedIndexedMedia(db, { relativePath: 'old/a.mp4', filename: 'a.mp4' });
        for (const invalidSyntax of ['', '   ', 'a//b', 'a/', 'a/b:c', 'a/b*c', 'a/b?c', 'a/b|c', 'a/foo.', 'a\0b']) {
          const res = await moveIndexedMediaFile(db, {
            mediaId: String(seeded.mediaId),
            targetSubdir: invalidSyntax,
            expectedRevision: 1,
            roots,
            stagingDir: `${uncRoot}/temp`,
            fileOps,
          });
          assert.equal(res.ok, false, `Expected '${invalidSyntax}' to fail`);
          assert.equal(res.code, 'INVALID_TARGET_SUBDIR', `Expected INVALID_TARGET_SUBDIR for '${invalidSyntax}'`);
        }

        for (const traversal of ['../secret', 'a/../b', './sub', '/abs', '\\abs', '\\\\NAS\\share', 'C:\\dir', 'D:/dir', '.trash', '2026/.trash', '.hidden']) {
          const res = await moveIndexedMediaFile(db, {
            mediaId: String(seeded.mediaId),
            targetSubdir: traversal,
            expectedRevision: 1,
            roots,
            stagingDir: `${uncRoot}/temp`,
            fileOps,
          });
          assert.equal(res.ok, false, `Expected '${traversal}' to fail`);
          assert.equal(res.code, 'PATH_TRAVERSAL_REJECTED', `Expected PATH_TRAVERSAL_REJECTED for '${traversal}'`);
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('moves an indexed video preserving tags, text fields, legacy_ids, manifest sync, audit, and auto-backup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-move-ok-'));
    try {
      const { nasRoot, dbPath, uncRoot, fileOps } = createMappedEnv(tmpDir);
      const fixedNow = () => new Date('2026-12-01T12:00:00.000Z');
      const service = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        dbPath,
        configuredUncRoot: uncRoot,
        ingestionFileOps: fileOps,
        autoDailyBackup: true,
        now: fixedNow,
      });
      await service.initialize();

      const rawFilename = ' clip with spaces .mp4';
      const srcRel = `old\\${rawFilename}`;
      fs.mkdirSync(path.join(nasRoot, 'old'), { recursive: true });
      fs.writeFileSync(path.join(nasRoot, 'old', rawFilename), 'video-bytes-123');

      const { db } = openMediaLibraryDatabase({ dbPath });
      let seeded: ReturnType<typeof seedIndexedMedia>;
      try {
        seeded = seedIndexedMedia(db, {
          relativePath: srcRel,
          filename: rawFilename,
          status: 'missing',
          tags: ['Alpha', 'Beta'],
          withTextField: true,
          withLegacyIds: true,
          withManifest: true,
        });
      } finally {
        db.close();
      }

      const moveRes = await service.moveMedia({
        mediaId: String(seeded.mediaId),
        targetSubdir: '2026\\12',
        expectedRevision: 1,
      });

      assert.equal(moveRes.ok, true, JSON.stringify(moveRes));
      assert.equal(moveRes.mediaId, String(seeded.mediaId));
      assert.equal(moveRes.rootId, 'nas-main');
      assert.equal(moveRes.previousRelativePath, srcRel);
      assert.equal(moveRes.relativePath, `2026/12/${rawFilename}`);
      assert.equal(moveRes.revision, 2);
      assert.ok(typeof moveRes.mutationId === 'number' && moveRes.mutationId > 0);

      assert.equal(fs.existsSync(path.join(nasRoot, 'old', rawFilename)), false);
      assert.equal(fs.readFileSync(path.join(nasRoot, '2026', '12', rawFilename), 'utf8'), 'video-bytes-123');

      const check = openMediaLibraryDatabase({ dbPath }).db;
      try {
        const media = check
          .prepare('SELECT relative_path, status, revision, title, catalog_number FROM media_files WHERE id = ?')
          .get(seeded.mediaId) as {
            relative_path: string;
            status: string;
            revision: number;
            title: string;
            catalog_number: string;
          };
        assert.equal(media.relative_path, `2026/12/${rawFilename}`);
        assert.equal(media.status, 'indexed');
        assert.equal(media.revision, 2);
        assert.equal(media.title, 'Sample Title');
        assert.equal(media.catalog_number, 'FC2-PPV-123456');

        const tagCount = Number(
          (check.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE media_id = ?').get(seeded.mediaId) as { c: number }).c,
        );
        assert.equal(tagCount, 2);

        const tfCount = Number(
          (check.prepare('SELECT COUNT(*) AS c FROM media_text_fields WHERE media_id = ?').get(seeded.mediaId) as { c: number }).c,
        );
        assert.equal(tfCount, 1);

        const legacyCount = Number(
          (check.prepare('SELECT COUNT(*) AS c FROM legacy_ids').get() as { c: number }).c,
        );
        assert.equal(legacyCount, 2);

        const manifestRow = check
          .prepare('SELECT target_relative_path FROM ingestion_manifests WHERE id = ?')
          .get(seeded.manifestId!) as { target_relative_path: string };
        assert.equal(manifestRow.target_relative_path, `2026/12/${rawFilename}`);

        const auditRow = check
          .prepare(`SELECT action, payload_json FROM mutation_log WHERE id = ?`)
          .get(moveRes.mutationId!) as { action: string; payload_json: string };
        assert.equal(auditRow.action, 'media.move');
        const payload = JSON.parse(auditRow.payload_json) as Record<string, unknown>;
        assert.equal(payload.fromRelativePath, srcRel);
        assert.equal(payload.toRelativePath, `2026/12/${rawFilename}`);
        assert.equal(payload.revision, 2);

        assert.equal(runDatabaseHealthChecks(check).ok, true);
      } finally {
        check.close();
      }

      const ops = await service.getOpsStatus();
      assert.ok(ops.backups.length >= 1, 'Expected auto-backup after move');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid move requests, collisions, stagingDir targets, degraded mode, active tasks, and rolls back on DB failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-move-reject-'));
    try {
      const { nasRoot, dbPath, uncRoot, roots, fileOps } = createMappedEnv(tmpDir);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath, appVersion: '0.7.12' });

        fs.mkdirSync(path.join(nasRoot, '2026', '11'), { recursive: true });
        fs.mkdirSync(path.join(nasRoot, '2026', '12'), { recursive: true });
        fs.mkdirSync(path.join(nasRoot, 'disk-dup'), { recursive: true });
        fs.writeFileSync(path.join(nasRoot, '2026', '11', 'clip.mp4'), 'payload-1');
        fs.writeFileSync(path.join(nasRoot, '2026', '12', 'clip.mp4'), 'payload-other');
        fs.writeFileSync(path.join(nasRoot, 'disk-dup', 'clip.mp4'), 'payload-on-disk');

        const s1 = seedIndexedMedia(db, {
          relativePath: '2026/11/clip.mp4',
          filename: 'clip.mp4',
          withManifest: true,
        });
        seedIndexedMedia(db, {
          relativePath: '2026\\12\\CLIP.MP4',
          filename: 'CLIP.MP4',
        });

        const stagingDir = `${uncRoot}\\temp`;

        // Empty, traversal, .trash, stagingDir, SAME_TARGET
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'INVALID_TARGET_SUBDIR');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '../escape', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'PATH_TRAVERSAL_REJECTED');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '/abs', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'PATH_TRAVERSAL_REJECTED');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: 'C:\\bad', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'PATH_TRAVERSAL_REJECTED');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '.trash', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'PATH_TRAVERSAL_REJECTED');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: 'temp', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'INVALID_TARGET_SUBDIR');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: 'temp/sub', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'INVALID_TARGET_SUBDIR');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '2026/11', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'SAME_TARGET');

        // Empty or whitespace stagingDir must fail closed (never bypass staging boundary)
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '2027/01', expectedRevision: 1, roots, stagingDir: '', fileOps })).code, 'INVALID_INPUT');
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '2027/01', expectedRevision: 1, roots, stagingDir: '   ', fileOps })).code, 'INVALID_INPUT');

        // Raw uncPath / tempPath rejected
        assert.equal(
          (await moveIndexedMediaFile(db, {
            mediaId: String(s1.mediaId),
            targetSubdir: '2027/01',
            expectedRevision: 1,
            uncPath: '\\\\NAS\\RealShare\\clip.mp4',
            roots,
            stagingDir,
            fileOps,
          } as unknown as Parameters<typeof moveIndexedMediaFile>[1])).code,
          'PATH_TRAVERSAL_REJECTED',
        );

        // DB case-insensitive & separator-agnostic collision
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '2026/12', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'TARGET_EXISTS');

        // Disk collision
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: 'disk-dup', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'TARGET_EXISTS');

        // Revision conflict
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '2027/01', expectedRevision: 99, roots, stagingDir, fileOps })).code, 'REVISION_CONFLICT');

        // Active linked manifest task -> IN_PROGRESS
        const taskLock = startIngestionTask(db, `manifest:${s1.manifestId!}`, 'commit', 'Busy');
        assert.equal(taskLock.acquired, true);
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(s1.mediaId), targetSubdir: '2027/01', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'IN_PROGRESS');
        db.prepare('DELETE FROM ingestion_tasks WHERE id = ?').run(taskLock.acquired ? taskLock.taskId : 0);

        // Missing source file -> FILE_NOT_FOUND
        const sMissing = seedIndexedMedia(db, { relativePath: '2026/11/missing.mp4', filename: 'missing.mp4' });
        assert.equal((await moveIndexedMediaFile(db, { mediaId: String(sMissing.mediaId), targetSubdir: '2027/01', expectedRevision: 1, roots, stagingDir, fileOps })).code, 'FILE_NOT_FOUND');

        // Concurrent revision bump between FS rename and DB commit -> rolls back physical move & returns REVISION_CONFLICT
        const racingFileOps: IngestionFileOps = {
          ...fileOps,
          rename: async (src, dest) => {
            await fileOps.rename(src, dest);
            if (dest.toLowerCase().includes('race-dir')) {
              db.prepare('UPDATE media_files SET revision = revision + 1 WHERE id = ?').run(s1.mediaId);
            }
          },
        };
        const raceRes = await moveIndexedMediaFile(db, {
          mediaId: String(s1.mediaId),
          targetSubdir: 'race-dir',
          expectedRevision: 1,
          roots,
          stagingDir,
          fileOps: racingFileOps,
        });
        assert.equal(raceRes.ok, false);
        assert.equal(raceRes.code, 'REVISION_CONFLICT');
        assert.equal(fs.existsSync(path.join(nasRoot, '2026', '11', 'clip.mp4')), true, 'Rollback must restore original file');
        assert.equal(fs.existsSync(path.join(nasRoot, 'race-dir', 'clip.mp4')), false, 'Rollback must vacate target path');

        // General DB failure (e.g., broken mutation_log trigger) rolls back physical move
        db.exec(`CREATE TRIGGER fail_move_audit BEFORE INSERT ON mutation_log WHEN NEW.action = 'media.move' BEGIN SELECT RAISE(ABORT, 'simulated audit fail'); END;`);
        const dbFailRes = await moveIndexedMediaFile(db, {
          mediaId: String(s1.mediaId),
          targetSubdir: 'rollback-dir',
          expectedRevision: 2,
          roots,
          stagingDir,
          fileOps,
        });
        assert.equal(dbFailRes.ok, false);
        assert.equal(dbFailRes.code, 'MOVE_FAILED');
        assert.equal(fs.existsSync(path.join(nasRoot, '2026', '11', 'clip.mp4')), true);
        assert.equal(fs.existsSync(path.join(nasRoot, 'rollback-dir', 'clip.mp4')), false);
      } finally {
        db.close();
      }

      // Degraded mode blocks moveMedia
      const degradedService = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        dbPath,
        configuredUncRoot: uncRoot,
        supportedMaxVersion: CURRENT_SCHEMA_VERSION - 1,
        ingestionFileOps: fileOps,
        autoDailyBackup: false,
      });
      const degRes = await degradedService.moveMedia({ mediaId: '1', targetSubdir: '2027/01', expectedRevision: 1 });
      assert.equal(degRes.ok, false);
      assert.equal(degRes.code, 'READ_ONLY_DEGRADED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('soft-deletes an indexed video to <root>/.trash, cleans DB/manifests cleanly for Reconcile, handles collisions & auto-backup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-ok-'));
    try {
      const { nasRoot, dbPath, uncRoot, roots, fileOps } = createMappedEnv(tmpDir);
      const fixedNow = () => new Date('2026-12-01T15:30:00.000Z');
      const stagingDir = path.join(nasRoot, 'temp');
      fs.mkdirSync(stagingDir, { recursive: true });
      fs.mkdirSync(path.join(nasRoot, '2026', '12'), { recursive: true });

      const payload = 'indexed-video-bytes-abcdef';
      const file1 = path.join(nasRoot, '2026', '12', 'movie.mp4');
      fs.writeFileSync(file1, payload);

      const service = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        dbPath,
        configuredUncRoot: uncRoot,
        configuredStagingDir: `${uncRoot}\\temp`,
        ingestionFileOps: fileOps,
        autoDailyBackup: true,
        now: fixedNow,
      });
      await service.initialize();

      const { db } = openMediaLibraryDatabase({ dbPath });
      let seeded: ReturnType<typeof seedIndexedMedia>;
      try {
        seeded = seedIndexedMedia(db, {
          relativePath: '2026/12/movie.mp4',
          filename: 'movie.mp4',
          tags: ['TagOne', 'TagTwo', 'TagThree'],
          withTextField: true,
          withLegacyIds: true,
          withManifest: true,
          withReviewQueue: true,
        });
      } finally {
        db.close();
      }

      const delRes = await service.deleteMedia({
        mediaId: String(seeded.mediaId),
        expectedRevision: 1,
      });
      assert.equal(delRes.ok, true, JSON.stringify(delRes));
      assert.equal(delRes.mediaId, String(seeded.mediaId));
      assert.equal(delRes.deletedTagCount, 3);
      assert.equal(delRes.fileSize, payload.length);
      assert.match(delRes.trashRelativePath ?? '', /^\.trash\/movie\.2026-12-01T15-30-00-000Z-[0-9a-f]{8}\.mp4$/);
      assert.ok(typeof delRes.mutationId === 'number' && delRes.mutationId > 0);

      assert.equal(fs.existsSync(file1), false);
      assert.equal(fs.readFileSync(path.join(nasRoot, delRes.trashRelativePath!), 'utf8'), payload);

      // Verify full DB cleanup + clean Reconcile + mutation_log
      const check = openMediaLibraryDatabase({ dbPath }).db;
      try {
        assert.equal(check.prepare('SELECT id FROM media_files WHERE id = ?').get(seeded.mediaId), undefined);
        assert.equal(Number((check.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE media_id = ?').get(seeded.mediaId) as { c: number }).c), 0);
        assert.equal(Number((check.prepare('SELECT COUNT(*) AS c FROM media_text_fields WHERE media_id = ?').get(seeded.mediaId) as { c: number }).c), 0);
        assert.equal(Number((check.prepare('SELECT COUNT(*) AS c FROM performer_review_queue').get() as { c: number }).c), 0);
        assert.equal(Number((check.prepare('SELECT COUNT(*) AS c FROM legacy_ids').get() as { c: number }).c), 0);
        assert.equal(Number((check.prepare('SELECT COUNT(*) AS c FROM ingestion_manifests WHERE id = ?').get(seeded.manifestId!) as { c: number }).c), 0);

        const audit = check
          .prepare(`SELECT action, payload_json FROM mutation_log WHERE id = ?`)
          .get(delRes.mutationId!) as { action: string; payload_json: string };
        assert.equal(audit.action, 'media.soft_delete');
        const auditPayload = JSON.parse(audit.payload_json) as Record<string, unknown>;
        assert.equal(auditPayload.deletedTagCount, 3);
        assert.deepEqual(auditPayload.deletedManifestIds, [seeded.manifestId]);
        assert.equal(auditPayload.trashRelativePath, delRes.trashRelativePath);

        assert.equal(runDatabaseHealthChecks(check).ok, true);

        const reconcile = await reconcileIngestionManifests(check, {
          roots,
          stagingDir: `${uncRoot}\\temp`,
          fileOps,
          now: fixedNow,
        });
        assert.equal(reconcile.ok, true);
        assert.equal(reconcile.errors.length, 0);
        assert.equal(reconcile.indexedButMissingMarked, 0);

        // Collision retry on .trash at identical timestamp
        fs.writeFileSync(file1, 'second-movie-payload');
        const seeded2 = seedIndexedMedia(check, { relativePath: '2026/12/movie.mp4', filename: 'movie.mp4' });
        let simulatedCollision = false;
        const collidingOps: IngestionFileOps = {
          ...fileOps,
          exists: async (p) => {
            if (!simulatedCollision && p.includes('/.trash/movie.')) {
              simulatedCollision = true;
              return true;
            }
            return fileOps.exists(p);
          },
        };
        const del2 = await softDeleteIndexedMediaFile(check, {
          mediaId: String(seeded2.mediaId),
          expectedRevision: 1,
          roots,
          fileOps: collidingOps,
          now: fixedNow,
        });
        assert.equal(del2.ok, true, JSON.stringify(del2));
        assert.equal(simulatedCollision, true);
        assert.notEqual(del2.trashRelativePath, delRes.trashRelativePath);
        assert.equal(fs.existsSync(path.join(nasRoot, del2.trashRelativePath!)), true);
      } finally {
        check.close();
      }

      const ops = await service.getOpsStatus();
      assert.ok(ops.backups.length >= 1, 'Expected auto-backup after soft-delete');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid soft-delete requests, missing source files without deleting DB row, and rolls back .trash move on DB failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delete-reject-'));
    try {
      const { nasRoot, dbPath, uncRoot, roots, fileOps } = createMappedEnv(tmpDir);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath, appVersion: '0.7.12' });

        fs.mkdirSync(path.join(nasRoot, '2026', '12'), { recursive: true });
        fs.writeFileSync(path.join(nasRoot, '2026', '12', 'keep.mp4'), 'keep-bytes');

        const sKeep = seedIndexedMedia(db, {
          relativePath: '2026/12/keep.mp4',
          filename: 'keep.mp4',
          tags: ['ProtectedTag'],
          withManifest: true,
        });
        const sMissing = seedIndexedMedia(db, {
          relativePath: '2026/12/missing.mp4',
          filename: 'missing.mp4',
          tags: ['KeepMyTag'],
        });
        const sHidden = seedIndexedMedia(db, {
          relativePath: '.trash/already.mp4',
          filename: 'already.mp4',
        });

        // Raw uncPath / tempPath rejected
        assert.equal(
          (await softDeleteIndexedMediaFile(db, {
            mediaId: String(sKeep.mediaId),
            expectedRevision: 1,
            tempPath: '\\\\NAS\\RealShare\\2026\\12\\keep.mp4',
            roots,
            fileOps,
          } as unknown as Parameters<typeof softDeleteIndexedMediaFile>[1])).code,
          'PATH_TRAVERSAL_REJECTED',
        );

        // Revision conflict
        assert.equal((await softDeleteIndexedMediaFile(db, { mediaId: String(sKeep.mediaId), expectedRevision: 42, roots, fileOps })).code, 'REVISION_CONFLICT');

        // Hidden / .trash source path rejected
        assert.equal((await softDeleteIndexedMediaFile(db, { mediaId: String(sHidden.mediaId), expectedRevision: 1, roots, fileOps })).code, 'PATH_TRAVERSAL_REJECTED');

        // Active linked manifest task -> IN_PROGRESS
        const lock = startIngestionTask(db, `manifest:${sKeep.manifestId!}`, 'commit', 'Busy');
        assert.equal(lock.acquired, true);
        assert.equal((await softDeleteIndexedMediaFile(db, { mediaId: String(sKeep.mediaId), expectedRevision: 1, roots, fileOps })).code, 'IN_PROGRESS');
        db.prepare('DELETE FROM ingestion_tasks WHERE id = ?').run(lock.acquired ? lock.taskId : 0);

        // FILE_NOT_FOUND must NEVER delete DB row or bound tags
        const missingRes = await softDeleteIndexedMediaFile(db, {
          mediaId: String(sMissing.mediaId),
          expectedRevision: 1,
          roots,
          fileOps,
        });
        assert.equal(missingRes.ok, false);
        assert.equal(missingRes.code, 'FILE_NOT_FOUND');
        assert.ok(db.prepare('SELECT id FROM media_files WHERE id = ?').get(sMissing.mediaId));
        assert.equal(Number((db.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE media_id = ?').get(sMissing.mediaId) as { c: number }).c), 1);

        // DB failure rolls back .trash move back to original path
        db.exec(`CREATE TRIGGER fail_del_audit BEFORE INSERT ON mutation_log WHEN NEW.action = 'media.soft_delete' BEGIN SELECT RAISE(ABORT, 'simulated delete audit fail'); END;`);
        const failRes = await softDeleteIndexedMediaFile(db, {
          mediaId: String(sKeep.mediaId),
          expectedRevision: 1,
          roots,
          fileOps,
        });
        assert.equal(failRes.ok, false);
        assert.equal(failRes.code, 'TRASH_MOVE_FAILED');
        assert.equal(fs.existsSync(path.join(nasRoot, '2026', '12', 'keep.mp4')), true, 'Rollback must restore file from .trash');
        assert.ok(db.prepare('SELECT id FROM media_files WHERE id = ?').get(sKeep.mediaId), 'DB row must remain intact');
      } finally {
        db.close();
      }

      // Degraded mode blocks deleteMedia
      const degradedService = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        dbPath,
        configuredUncRoot: uncRoot,
        supportedMaxVersion: CURRENT_SCHEMA_VERSION - 1,
        ingestionFileOps: fileOps,
        autoDailyBackup: false,
      });
      const degRes = await degradedService.deleteMedia({ mediaId: '1', expectedRevision: 1 });
      assert.equal(degRes.ok, false);
      assert.equal(degRes.code, 'READ_ONLY_DEGRADED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rolls back filesystem move and soft-delete when BEGIN IMMEDIATE fails under SQLITE_BUSY', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tx-busy-'));
    try {
      const { nasRoot, dbPath, uncRoot, roots, fileOps } = createMappedEnv(tmpDir);
      const { db } = openMediaLibraryDatabase({ dbPath });
      const blocker = new DatabaseSync(dbPath);
      try {
        await migrateDatabase(db, { dbPath, appVersion: '0.7.12' });
        db.exec('PRAGMA busy_timeout = 0;');

        fs.mkdirSync(path.join(nasRoot, '2026', '12'), { recursive: true });
        const srcDiskPath = path.join(nasRoot, '2026', '12', 'locked.mp4');
        fs.writeFileSync(srcDiskPath, 'busy-tx-bytes');

        const seeded = seedIndexedMedia(db, {
          relativePath: '2026/12/locked.mp4',
          filename: 'locked.mp4',
        });

        let lockHeld = false;
        const lockingMoveOps: IngestionFileOps = {
          ...fileOps,
          rename: async (src, dest) => {
            await fileOps.rename(src, dest);
            if (!lockHeld && dest.toLowerCase().includes('busy-dest')) {
              blocker.exec('BEGIN EXCLUSIVE;');
              lockHeld = true;
            }
          },
        };

        const moveRes = await moveIndexedMediaFile(db, {
          mediaId: String(seeded.mediaId),
          targetSubdir: 'busy-dest',
          expectedRevision: 1,
          roots,
          stagingDir: `${uncRoot}\\temp`,
          fileOps: lockingMoveOps,
        });
        if (lockHeld) {
          blocker.exec('ROLLBACK;');
          lockHeld = false;
        }

        assert.equal(moveRes.ok, false);
        assert.equal(moveRes.code, 'MOVE_FAILED');
        assert.equal(fs.readFileSync(srcDiskPath, 'utf8'), 'busy-tx-bytes');
        assert.equal(fs.existsSync(path.join(nasRoot, 'busy-dest', 'locked.mp4')), false);
        const afterMoveRow = db.prepare('SELECT relative_path, revision FROM media_files WHERE id = ?').get(seeded.mediaId) as {
          relative_path: string;
          revision: number;
        };
        assert.equal(afterMoveRow.relative_path, '2026/12/locked.mp4');
        assert.equal(afterMoveRow.revision, 1);

        const lockingDeleteOps: IngestionFileOps = {
          ...fileOps,
          rename: async (src, dest) => {
            await fileOps.rename(src, dest);
            if (!lockHeld && dest.includes('/.trash/')) {
              blocker.exec('BEGIN EXCLUSIVE;');
              lockHeld = true;
            }
          },
        };

        const delRes = await softDeleteIndexedMediaFile(db, {
          mediaId: String(seeded.mediaId),
          expectedRevision: 1,
          roots,
          fileOps: lockingDeleteOps,
        });
        if (lockHeld) {
          blocker.exec('ROLLBACK;');
          lockHeld = false;
        }

        assert.equal(delRes.ok, false);
        assert.equal(delRes.code, 'TRASH_MOVE_FAILED');
        assert.equal(fs.readFileSync(srcDiskPath, 'utf8'), 'busy-tx-bytes');
        assert.deepEqual(fs.readdirSync(path.join(nasRoot, '.trash')), []);
        assert.ok(db.prepare('SELECT id FROM media_files WHERE id = ?').get(seeded.mediaId));
      } finally {
        try {
          if (blocker.isTransaction) blocker.exec('ROLLBACK;');
        } catch {
          // Ignore cleanup rollback error.
        }
        blocker.close();
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves secondary root UNC paths during move and soft-delete without touching primary share files', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-multi-root-'));
    try {
      const mainDiskRoot = path.join(tmpDir, 'share-main');
      const secondaryDiskRoot = path.join(tmpDir, 'share-secondary');
      fs.mkdirSync(path.join(mainDiskRoot, '2026'), { recursive: true });
      fs.mkdirSync(path.join(secondaryDiskRoot, '2026'), { recursive: true });

      const mainFile = path.join(mainDiskRoot, '2026', 'clip.mp4');
      const secondaryFile = path.join(secondaryDiskRoot, '2026', 'clip.mp4');
      fs.writeFileSync(mainFile, 'main-share-payload');
      fs.writeFileSync(secondaryFile, 'secondary-share-payload');

      const mapMultiRoot = (p: string): string => {
        const norm = p.replace(/\//g, '\\');
        if (norm.toLowerCase().startsWith('\\\\nas\\main')) {
          const rel = norm.slice('\\\\nas\\main'.length).replace(/^\\+/, '').replace(/\\/g, '/');
          return rel ? path.join(mainDiskRoot, rel) : mainDiskRoot;
        }
        if (norm.toLowerCase().startsWith('\\\\nas\\secondary')) {
          const rel = norm.slice('\\\\nas\\secondary'.length).replace(/^\\+/, '').replace(/\\/g, '/');
          return rel ? path.join(secondaryDiskRoot, rel) : secondaryDiskRoot;
        }
        return p;
      };
      const multiOps: IngestionFileOps = {
        exists: (p) => defaultIngestionFileOps.exists(mapMultiRoot(p)),
        statSize: (p) => defaultIngestionFileOps.statSize(mapMultiRoot(p)),
        sha256: (p) => defaultIngestionFileOps.sha256(mapMultiRoot(p)),
        readRange: (p, offset, length) => defaultIngestionFileOps.readRange(mapMultiRoot(p), offset, length),
        ensureDir: (d) => defaultIngestionFileOps.ensureDir(mapMultiRoot(d)),
        rename: (src, dest) => defaultIngestionFileOps.rename(mapMultiRoot(src), mapMultiRoot(dest)),
        copyFile: (src, dest) => defaultIngestionFileOps.copyFile(mapMultiRoot(src), mapMultiRoot(dest)),
        removeFile: (p) => defaultIngestionFileOps.removeFile(mapMultiRoot(p)),
      };

      const dbPath = path.join(tmpDir, 'library.sqlite3');
      const service = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        dbPath,
        configuredUncRoot: '\\\\NAS\\Main',
        ingestionFileOps: multiOps,
        autoDailyBackup: false,
      });
      await service.initialize();

      const { db } = openMediaLibraryDatabase({ dbPath });
      let secondarySeed: ReturnType<typeof seedIndexedMedia>;
      try {
        seedIndexedMedia(db, {
          rootId: 'nas-main',
          uncRoot: '\\\\NAS\\Main',
          relativePath: '2026/clip.mp4',
          filename: 'clip.mp4',
        });
        secondarySeed = seedIndexedMedia(db, {
          rootId: 'nas-secondary',
          uncRoot: '\\\\NAS\\Secondary',
          relativePath: '2026/clip.mp4',
          filename: 'clip.mp4',
        });
      } finally {
        db.close();
      }

      const moveRes = await service.moveMedia({
        mediaId: String(secondarySeed.mediaId),
        targetSubdir: 'archive/2026',
        expectedRevision: 1,
      });
      assert.equal(moveRes.ok, true, JSON.stringify(moveRes));
      assert.equal(moveRes.rootId, 'nas-secondary');
      assert.equal(fs.existsSync(secondaryFile), false);
      assert.equal(fs.readFileSync(path.join(secondaryDiskRoot, 'archive', '2026', 'clip.mp4'), 'utf8'), 'secondary-share-payload');
      assert.equal(fs.readFileSync(mainFile, 'utf8'), 'main-share-payload');
      assert.equal(fs.existsSync(path.join(mainDiskRoot, 'archive', '2026', 'clip.mp4')), false);

      const delRes = await service.deleteMedia({
        mediaId: String(secondarySeed.mediaId),
        expectedRevision: 2,
      });
      assert.equal(delRes.ok, true, JSON.stringify(delRes));
      assert.equal(fs.existsSync(path.join(secondaryDiskRoot, 'archive', '2026', 'clip.mp4')), false);
      assert.equal(fs.readFileSync(path.join(secondaryDiskRoot, delRes.trashRelativePath!), 'utf8'), 'secondary-share-payload');
      assert.equal(fs.readFileSync(mainFile, 'utf8'), 'main-share-payload');
      assert.equal(fs.existsSync(path.join(mainDiskRoot, '.trash')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unknown uncPath and tempPath keys in generated Typert moveMedia and deleteMedia input codecs', async () => {
    const { TYPERT } = await import('../../bundle/lib/typert.host.js');
    type SafeParseSchema = { safeParse: (v: unknown) => { success: boolean } };
    type TypertInvocation = {
      namespace?: string;
      method?: string;
      parameters?: Array<{
        codec?: { create?: () => SafeParseSchema };
        strictCodec?: { create?: () => SafeParseSchema };
      }>;
    };
    const manifest = TYPERT as { invocations: TypertInvocation[] };

    const moveInv = manifest.invocations.find((i) => i.namespace === 'mediaLibrary' && i.method === 'moveMedia');
    const deleteInv = manifest.invocations.find((i) => i.namespace === 'mediaLibrary' && i.method === 'deleteMedia');
    assert.ok(moveInv, 'Expected mediaLibrary/moveMedia invocation');
    assert.ok(deleteInv, 'Expected mediaLibrary/deleteMedia invocation');

    for (const codecKey of ['codec', 'strictCodec'] as const) {
      const moveSchema: SafeParseSchema | undefined = moveInv.parameters?.[0]?.[codecKey]?.create?.();
      const deleteSchema: SafeParseSchema | undefined = deleteInv.parameters?.[0]?.[codecKey]?.create?.();
      assert.ok(moveSchema);
      assert.ok(deleteSchema);

      assert.equal(moveSchema.safeParse({ mediaId: '1', targetSubdir: '2026/12', expectedRevision: 1 }).success, true);
      assert.equal(moveSchema.safeParse({ mediaId: '1', targetSubdir: '2026/12', expectedRevision: 1, uncPath: '\\\\NAS\\Share\\a.mp4' }).success, false);
      assert.equal(moveSchema.safeParse({ mediaId: '1', targetSubdir: '2026/12', expectedRevision: 1, tempPath: '\\\\NAS\\Share\\temp\\a.mp4' }).success, false);

      assert.equal(deleteSchema.safeParse({ mediaId: '1', expectedRevision: 1 }).success, true);
      assert.equal(deleteSchema.safeParse({ mediaId: '1', expectedRevision: 1, uncPath: '\\\\NAS\\Share\\a.mp4' }).success, false);
      assert.equal(deleteSchema.safeParse({ mediaId: '1', expectedRevision: 1, tempPath: '\\\\NAS\\Share\\temp\\a.mp4' }).success, false);
    }
  });

  it('detects staging boundary equivalence across symlinked aliases via realpath', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-staging-alias-'));
    try {
      const realStaging = path.join(tmpDir, 'root', 'staging-real');
      const nestedDir = path.join(realStaging, 'sub');
      const siblingDir = path.join(tmpDir, 'root', 'staging-real-sibling');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.mkdirSync(siblingDir, { recursive: true });

      const stagingAlias = path.join(tmpDir, 'staging-alias');
      fs.symlinkSync(realStaging, stagingAlias);

      assert.equal(await isDirectoryInsideOrEqualRealpath(realStaging, stagingAlias), true);
      assert.equal(await isDirectoryInsideOrEqualRealpath(nestedDir, stagingAlias), true);
      assert.equal(await isDirectoryInsideOrEqualRealpath(siblingDir, stagingAlias), false);
      assert.equal(await isDirectoryInsideOrEqualRealpath(siblingDir, path.join(tmpDir, 'does-not-exist')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects symlink ancestor segments in ensureContainedDirectory before creating subdirectories outside baseDir', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dir-contain-'));
    try {
      const baseDir = path.join(tmpDir, 'base');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(baseDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      fs.symlinkSync(outsideDir, path.join(baseDir, 'link'));

      const escapeRes = await ensureContainedDirectory(
        baseDir,
        path.join(baseDir, 'link', 'nested'),
        defaultIngestionFileOps,
      );
      assert.equal(escapeRes.ok, false);
      if (!escapeRes.ok) {
        assert.equal(escapeRes.code, 'PATH_TRAVERSAL_REJECTED');
      }
      assert.equal(fs.existsSync(path.join(outsideDir, 'nested')), false, 'Must never create directory outside baseDir');

      const okRes = await ensureContainedDirectory(
        baseDir,
        path.join(baseDir, 'safe', 'nested'),
        defaultIngestionFileOps,
      );
      assert.equal(okRes.ok, true);
      assert.equal(fs.existsSync(path.join(baseDir, 'safe', 'nested')), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('detects exact canonical DB path collisions before touching disk', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-exact-collision-'));
    try {
      const { nasRoot, dbPath, uncRoot, roots, fileOps } = createMappedEnv(tmpDir);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath, appVersion: '0.7.12' });

        fs.mkdirSync(path.join(nasRoot, 'Old'), { recursive: true });
        const srcDiskPath = path.join(nasRoot, 'Old', 'clip.mp4');
        fs.writeFileSync(srcDiskPath, 'video-bytes');

        seedIndexedMedia(db, {
          relativePath: 'New/clip.mp4',
          filename: 'clip.mp4',
        });
        const movable = seedIndexedMedia(db, {
          relativePath: 'Old/clip.mp4',
          filename: 'clip.mp4',
        });

        const res = await moveIndexedMediaFile(db, {
          mediaId: String(movable.mediaId),
          targetSubdir: 'New',
          expectedRevision: 1,
          roots,
          stagingDir: `${uncRoot}/temp`,
          fileOps,
        });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'TARGET_EXISTS');
        assert.equal(fs.readFileSync(srcDiskPath, 'utf8'), 'video-bytes');
        assert.equal(fs.existsSync(path.join(nasRoot, 'New', 'clip.mp4')), false);
        const row = db.prepare('SELECT relative_path, revision FROM media_files WHERE id = ?').get(movable.mediaId) as {
          relative_path: string;
          revision: number;
        };
        assert.equal(row.relative_path, 'Old/clip.mp4');
        assert.equal(row.revision, 1);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caps .trash filenames to <= 240 UTF-8 bytes without splitting multi-byte CJK/emoji or losing extension (#139)', () => {
    const stamp = '2026-12-20T16-50-00-000Z';
    const randHex = 'deadbeef';
    const longCjk = `${'日本語タイトルテスト'.repeat(15)}😀.mp4`;
    assert.ok(Buffer.byteLength(longCjk, 'utf8') > 255);

    const safe = buildSafeTrashFilename(longCjk, stamp, randHex);
    assert.ok(Buffer.byteLength(safe, 'utf8') <= 240, `Expected <= 240 bytes, got ${Buffer.byteLength(safe, 'utf8')}`);
    assert.ok(safe.endsWith(`.${stamp}-${randHex}.mp4`), `Expected preserved suffix+ext, got ${safe}`);
    assert.equal(safe.includes('\uFFFD'), false, 'Must not contain replacement character from split UTF-8');
    // Verify no lone surrogates
    assert.equal(/[\uD800-\uDFFF]/.test(safe), false, 'Must not contain broken surrogate pair');

    const shortName = buildSafeTrashFilename('clip.mkv', stamp, randHex);
    assert.equal(shortName, `clip.${stamp}-${randHex}.mkv`);
  });

  it('purges missing catalog records safely with root-online and file-absent guards, and supports non-launching probeMedia (#139)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-purge-missing-'));
    const { nasRoot, dbPath, uncRoot, roots, fileOps } = createMappedEnv(tmpDir);
    try {
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath });
        const missingItem = seedIndexedMedia(db, {
          relativePath: '2026/gone.mp4',
          filename: 'gone.mp4',
          status: 'missing',
          tags: ['TagA', 'TagB'],
          withTextField: true,
          withLegacyIds: true,
          withManifest: true,
        });
        const existingItem = seedIndexedMedia(db, {
          relativePath: '2026/still-here.mp4',
          filename: 'still-here.mp4',
          status: 'missing',
          tags: ['KeepTag'],
        });
        const existingDiskPath = path.join(nasRoot, '2026', 'still-here.mp4');
        fs.mkdirSync(path.dirname(existingDiskPath), { recursive: true });
        fs.writeFileSync(existingDiskPath, 'restored-video');

        // 1. Refuse purge when file actually exists on disk
        const existsErr = await softDeleteIndexedMediaFile(db, {
          mediaId: String(existingItem.mediaId),
          expectedRevision: 1,
          purgeMissing: true,
          roots,
          fileOps,
        });
        assert.equal(existsErr.ok, false);
        assert.equal(existsErr.code, 'FILE_EXISTS_ON_DISK');
        assert.ok(db.prepare('SELECT id FROM media_files WHERE id = ?').get(existingItem.mediaId));

        // 2. Refuse purge when NAS root is unreachable / offline
        const offlineFileOps: IngestionFileOps = {
          ...fileOps,
          exists: async (p) => (p === uncRoot ? false : fileOps.exists(p)),
        };
        const offlineErr = await softDeleteIndexedMediaFile(db, {
          mediaId: String(missingItem.mediaId),
          expectedRevision: 1,
          purgeMissing: true,
          roots,
          fileOps: offlineFileOps,
        });
        assert.equal(offlineErr.ok, false);
        assert.equal(offlineErr.code, 'NAS_OFFLINE_OR_TIMEOUT');
        assert.ok(db.prepare('SELECT id FROM media_files WHERE id = ?').get(missingItem.mediaId));

        // 3. Purge succeeds when root is online and file is absent
        const purged = await softDeleteIndexedMediaFile(db, {
          mediaId: String(missingItem.mediaId),
          expectedRevision: 1,
          purgeMissing: true,
          roots,
          fileOps,
        });
        assert.equal(purged.ok, true);
        assert.equal(purged.purgedMissing, true);
        assert.equal(purged.deletedTagCount, 2);
        assert.equal(db.prepare('SELECT id FROM media_files WHERE id = ?').get(missingItem.mediaId), undefined);
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS c FROM ingestion_manifests WHERE indexed_media_id = ?').get(missingItem.mediaId) as { c: number }).c,
          0,
        );
        const audit = db
          .prepare("SELECT action FROM mutation_log WHERE action = 'media.purge_missing' ORDER BY id DESC LIMIT 1")
          .get() as { action: string } | undefined;
        assert.equal(audit?.action, 'media.purge_missing');
      } finally {
        db.close();
      }

      // 4. Verify non-launching probeMedia recovers status 'missing' -> 'indexed' without calling opener
      let openerCalls = 0;
      const service = new MediaLibrarySpikeService({
        baseDir: tmpDir,
        dbPath,
        configuredUncRoot: uncRoot,
        roots,
        fileProbe: async (resolved) => ({ ok: resolved.includes('still-here.mp4') }),
        opener: {
          openPath: async () => { openerCalls += 1; },
          revealPath: async () => { openerCalls += 1; },
        },
      });
      await service.initialize();
      const probeRes = await service.probeMedia('2');
      assert.equal(probeRes.ok, true);
      assert.equal(probeRes.action, 'probe');
      assert.equal(openerCalls, 0);

      const { db: verifyDb } = openMediaLibraryDatabase({ dbPath });
      try {
        const statusRow = verifyDb.prepare('SELECT status FROM media_files WHERE id = 2').get() as { status: string };
        assert.equal(statusRow.status, 'indexed');
      } finally {
        verifyDb.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refuses purgeMissing via production containment when root realpath fails with ENOENT after lstat succeeds (#139)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-purge-real-containment-'));
    const realNasRoot = path.join(tmpDir, 'real-nas');
    fs.mkdirSync(realNasRoot, { recursive: true });
    const realUncRoot = `/${realNasRoot.replace(/\\/g, '/')}`;
    const dbPath = path.join(tmpDir, 'library.sqlite3');
    const realRoots: MediaRootConfig[] = [
      { rootId: 'nas-main', label: 'NAS Main', canonicalUncRoot: realUncRoot, enabled: true },
    ];
    try {
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath });
        const goneItem = seedIndexedMedia(db, {
          uncRoot: realUncRoot,
          relativePath: '2026/real-gone.mp4',
          filename: 'real-gone.mp4',
          status: 'missing',
          tags: ['TagA', 'TagB'],
          withTextField: true,
          withLegacyIds: true,
          withManifest: true,
        });
        const hereItem = seedIndexedMedia(db, {
          uncRoot: realUncRoot,
          relativePath: '2026/real-here.mp4',
          filename: 'real-here.mp4',
          status: 'missing',
          tags: ['KeepTag'],
        });
        const hereDiskPath = path.join(realNasRoot, '2026', 'real-here.mp4');
        fs.mkdirSync(path.dirname(hereDiskPath), { recursive: true });
        fs.writeFileSync(hereDiskPath, 'present-bytes');

        // Case 1: root lstat succeeds, root realpath throws ENOENT -> MUST return NAS_OFFLINE_OR_TIMEOUT and keep DB rows
        const origRealpath = fsp.realpath.bind(fsp);
        const realpathMock = mock.method(fsp, 'realpath', async (p: fs.PathLike, ...rest: unknown[]) => {
          if (String(p) === realUncRoot) {
            throw Object.assign(new Error('simulated root realpath ENOENT'), { code: 'ENOENT' });
          }
          return origRealpath(p, ...(rest as []));
        });
        try {
          const rootFailRes = await softDeleteIndexedMediaFile(db, {
            mediaId: String(goneItem.mediaId),
            expectedRevision: 1,
            purgeMissing: true,
            roots: realRoots,
          });
          assert.equal(rootFailRes.ok, false);
          assert.equal(rootFailRes.code, 'NAS_OFFLINE_OR_TIMEOUT');
          assert.ok(db.prepare('SELECT id FROM media_files WHERE id = ?').get(goneItem.mediaId));
          assert.equal(
            (db.prepare('SELECT COUNT(*) AS c FROM media_tags WHERE media_id = ?').get(goneItem.mediaId) as { c: number }).c,
            2,
          );
          assert.equal(
            (db.prepare('SELECT COUNT(*) AS c FROM ingestion_manifests WHERE indexed_media_id = ?').get(goneItem.mediaId) as { c: number }).c,
            1,
          );
        } finally {
          realpathMock.mock.restore();
        }

        // Case 2: production containment rejects purge when file actually exists on disk
        const existsRes = await softDeleteIndexedMediaFile(db, {
          mediaId: String(hereItem.mediaId),
          expectedRevision: 1,
          purgeMissing: true,
          roots: realRoots,
        });
        assert.equal(existsRes.ok, false);
        assert.equal(existsRes.code, 'FILE_EXISTS_ON_DISK');
        assert.ok(db.prepare('SELECT id FROM media_files WHERE id = ?').get(hereItem.mediaId));

        // Case 3: production containment allows purge when root is healthy and descendant is genuinely missing
        const purgedRes = await softDeleteIndexedMediaFile(db, {
          mediaId: String(goneItem.mediaId),
          expectedRevision: 1,
          purgeMissing: true,
          roots: realRoots,
        });
        assert.equal(purgedRes.ok, true);
        assert.equal(purgedRes.purgedMissing, true);
        assert.equal(purgedRes.deletedTagCount, 2);
        assert.equal(db.prepare('SELECT id FROM media_files WHERE id = ?').get(goneItem.mediaId), undefined);
        assert.equal(
          (db.prepare('SELECT COUNT(*) AS c FROM ingestion_manifests WHERE indexed_media_id = ?').get(goneItem.mediaId) as { c: number }).c,
          0,
        );
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
