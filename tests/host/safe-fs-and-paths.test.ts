import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrateDatabase, openMediaLibraryDatabase } from '../../src/db/schema.ts';
import * as pathsModule from '../../src/domain/paths.ts';
import {
  isNetworkSharePath,
  joinContainedPath,
  joinRelativePath,
  normalizeAbsolutePath,
  normalizeRelativePath,
  normalizeUncRoot,
  resolveMediaRootPath,
  VIDEO_EXTENSIONS,
} from '../../src/domain/paths.ts';
import { importTagStudioDatabase } from '../../src/import/tagstudio-importer.ts';
import { inventoryTagStudioDatabase } from '../../src/inventory/tagstudio-inventory.ts';
import {
  checkExistingTarget,
  defaultIngestionFileOps,
  ensureContainedDirectory,
  inspectContainedFile,
  moveToSafeTrash,
  snapshotFileFingerprint,
} from '../../src/fs-safe-ops.ts';
import {
  commitIngestionManifest,
  ensureManifestForStagingFile,
  reconcileIngestionManifests,
  reviewIngestionManifest,
} from '../../src/ingestion/index.ts';
import type { MediaRootConfig } from '../../src/types.ts';

const POSIX_UNC_SKIP =
  process.platform === 'win32'
    ? 'POSIX //tmp UNC simulation requires POSIX leading slash; direct fs-safe-ops containment tests run on all platforms'
    : false;

function setupRealFsIngestion(tmpDir: string) {
  const nasRoot = path.join(tmpDir, 'real-nas');
  const stagingDir = path.join(nasRoot, 'temp');
  fs.mkdirSync(stagingDir, { recursive: true });
  const uncRoot = `/${nasRoot.replace(/\\/g, '/')}`;
  const uncStaging = `/${stagingDir.replace(/\\/g, '/')}`;
  const dbPath = path.join(tmpDir, 'library.sqlite3');
  const roots: MediaRootConfig[] = [
    { rootId: 'nas-main', label: 'NAS Main', canonicalUncRoot: uncRoot, enabled: true },
  ];
  return { nasRoot, stagingDir, uncRoot, uncStaging, dbPath, roots };
}

describe('Safe FS Ops & Ingestion Containment Regressions (Issue #143)', () => {
  it('B1: commitIngestionManifest rejects symlink destination directory without moving file outside root', { skip: POSIX_UNC_SKIP }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-commit-symdir-'));
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    try {
      const { nasRoot, stagingDir, uncStaging, dbPath, roots } = setupRealFsIngestion(tmpDir);
      const srcFile = path.join(stagingDir, 'FC2-PPV-1111111.mp4');
      fs.writeFileSync(srcFile, 'secret-video-payload');
      // Plant symlink directory at `ingested` pointing outside the allowlisted NAS root.
      fs.symlinkSync(outsideDir, path.join(nasRoot, 'ingested'), 'dir');

      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath });
        const manifest = await ensureManifestForStagingFile(db, {
          relativePath: 'FC2-PPV-1111111.mp4',
          stagingDir: uncStaging,
          targetRootId: 'nas-main',
          targetSubdir: 'ingested',
          autoDateSubdir: false,
          roots,
        });
        const reviewed = reviewIngestionManifest(db, {
          manifestId: manifest.id,
          decision: 'approved',
        });
        assert.equal(reviewed.ok, true);

        const res = await commitIngestionManifest(db, {
          manifestId: manifest.id,
          roots,
          stagingDir: uncStaging,
          targetSubdir: 'ingested',
          autoDateSubdir: false,
        });
        assert.equal(res.ok, false, 'Expected commitIngestionManifest to reject symlink destination dir');
        assert.equal(fs.existsSync(srcFile), true, 'Staging source file must remain untouched');
        assert.equal(
          fs.existsSync(path.join(outsideDir, 'FC2-PPV-1111111.mp4')),
          false,
          'File must never escape outside the allowlisted root via symlink dir',
        );
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1: commitIngestionManifest refuses to overwrite a dangling symlink at destination', { skip: POSIX_UNC_SKIP }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-commit-dangling-'));
    try {
      const { nasRoot, stagingDir, uncStaging, dbPath, roots } = setupRealFsIngestion(tmpDir);
      const srcFile = path.join(stagingDir, 'FC2-PPV-2222222.mp4');
      fs.writeFileSync(srcFile, 'dangling-test-payload');
      const destDir = path.join(nasRoot, 'ingested');
      fs.mkdirSync(destDir, { recursive: true });
      const danglingDest = path.join(destDir, 'FC2-PPV-2222222.mp4');
      fs.symlinkSync(path.join(tmpDir, 'nonexistent-target.mp4'), danglingDest);

      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath });
        const manifest = await ensureManifestForStagingFile(db, {
          relativePath: 'FC2-PPV-2222222.mp4',
          stagingDir: uncStaging,
          targetRootId: 'nas-main',
          targetSubdir: 'ingested',
          autoDateSubdir: false,
          roots,
        });
        const reviewed = reviewIngestionManifest(db, {
          manifestId: manifest.id,
          decision: 'approved',
        });
        assert.equal(reviewed.ok, true);

        const res = await commitIngestionManifest(db, {
          manifestId: manifest.id,
          roots,
          stagingDir: uncStaging,
          targetSubdir: 'ingested',
          autoDateSubdir: false,
        });
        assert.equal(res.ok, false, 'Expected commitIngestionManifest to refuse overwriting dangling symlink');
        assert.equal(fs.existsSync(srcFile), true, 'Staging source file must remain intact');
        assert.equal(fs.lstatSync(danglingDest).isSymbolicLink(), true, 'Dangling symlink must not be clobbered');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1: commitIngestionManifest rejects symlink source file inside stagingDir', { skip: POSIX_UNC_SKIP }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-commit-symsrc-'));
    try {
      const { stagingDir, uncStaging, dbPath, roots } = setupRealFsIngestion(tmpDir);
      const externalFile = path.join(tmpDir, 'external-secret.mp4');
      fs.writeFileSync(externalFile, 'external-file-bytes');
      const symSrc = path.join(stagingDir, 'FC2-PPV-3333333.mp4');
      fs.symlinkSync(externalFile, symSrc);

      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath });
        const manifest = await ensureManifestForStagingFile(db, {
          relativePath: 'FC2-PPV-3333333.mp4',
          stagingDir: uncStaging,
          targetRootId: 'nas-main',
          targetSubdir: 'ingested',
          autoDateSubdir: false,
          roots,
        });
        const reviewed = reviewIngestionManifest(db, {
          manifestId: manifest.id,
          decision: 'approved',
        });
        assert.equal(reviewed.ok, true);

        const res = await commitIngestionManifest(db, {
          manifestId: manifest.id,
          roots,
          stagingDir: uncStaging,
          targetSubdir: 'ingested',
          autoDateSubdir: false,
        });
        assert.equal(res.ok, false, 'Expected commitIngestionManifest to reject symlink source');
        assert.equal(fs.lstatSync(symSrc).isSymbolicLink(), true, 'Symlink source must not be moved');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B4: ensureContainedDirectory supports targetDir === baseDir for real dir and rejects symlink baseDir', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ensure-equal-'));
    try {
      const realDir = path.join(tmpDir, 'root');
      const linkDir = path.join(tmpDir, 'link-root');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

      const okRes = await ensureContainedDirectory(realDir, realDir, defaultIngestionFileOps);
      assert.equal(okRes.ok, true, 'Real baseDir === targetDir should succeed');

      const badRes = await ensureContainedDirectory(linkDir, linkDir, defaultIngestionFileOps);
      assert.equal(badRes.ok, false, 'Symlink baseDir must still be rejected');
      if (!badRes.ok) {
        assert.equal(badRes.code, 'PATH_TRAVERSAL_REJECTED');
      }

      const sampleFile = path.join(realDir, 'sample.sqlite3');
      fs.writeFileSync(sampleFile, 'sqlite-bytes');
      const fp = snapshotFileFingerprint(sampleFile);
      assert.equal(fp.size, 12);
      assert.equal(fp.hasWalFile, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1: commitIngestionManifest supports root-level target (targetDir === canonicalRoot) and rejects symlink existing destination', { skip: POSIX_UNC_SKIP }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-commit-rootlevel-'));
    try {
      const { nasRoot, stagingDir, uncStaging, dbPath, roots } = setupRealFsIngestion(tmpDir);
      const src1 = path.join(stagingDir, 'FC2-PPV-4444444.mp4');
      fs.writeFileSync(src1, 'root-level-payload');

      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath });
        // Root-level ingestion (empty targetSubdir, autoDateSubdir=false -> destDir === canonicalRoot)
        const m1 = await ensureManifestForStagingFile(db, {
          relativePath: 'FC2-PPV-4444444.mp4',
          stagingDir: uncStaging,
          targetRootId: 'nas-main',
          targetSubdir: '',
          autoDateSubdir: false,
          roots,
        });
        assert.equal(reviewIngestionManifest(db, { manifestId: m1.id, decision: 'approved' }).ok, true);
        const r1 = await commitIngestionManifest(db, {
          manifestId: m1.id,
          roots,
          stagingDir: uncStaging,
          targetSubdir: '',
          autoDateSubdir: false,
        });
        assert.equal(r1.ok, true, `Root-level commit should succeed, got: ${r1.message}`);
        assert.equal(fs.existsSync(path.join(nasRoot, 'FC2-PPV-4444444.mp4')), true);
        assert.equal(fs.existsSync(src1), false);

        // Existing destination that is a symlink pointing outside root must be rejected
        const external = path.join(tmpDir, 'ext-same-size.mp4');
        fs.writeFileSync(external, 'same-size-bytes!!');
        const src2 = path.join(stagingDir, 'FC2-PPV-5555555.mp4');
        fs.writeFileSync(src2, 'same-size-bytes!!');
        const destDir = path.join(nasRoot, 'ingested');
        fs.mkdirSync(destDir, { recursive: true });
        fs.symlinkSync(external, path.join(destDir, 'FC2-PPV-5555555.mp4'));

        const m2 = await ensureManifestForStagingFile(db, {
          relativePath: 'FC2-PPV-5555555.mp4',
          stagingDir: uncStaging,
          targetRootId: 'nas-main',
          targetSubdir: 'ingested',
          autoDateSubdir: false,
          roots,
        });
        assert.equal(reviewIngestionManifest(db, { manifestId: m2.id, decision: 'approved' }).ok, true);
        const r2 = await commitIngestionManifest(db, {
          manifestId: m2.id,
          roots,
          stagingDir: uncStaging,
          targetSubdir: 'ingested',
          autoDateSubdir: false,
        });
        assert.equal(r2.ok, false, 'Expected existing symlink destination to be rejected');
        assert.equal(fs.existsSync(src2), true);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1 (R1 regressions): commit rejects dangling staging symlink on existing dest, and reconcile cannot bypass symlink dest dir', { skip: POSIX_UNC_SKIP }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-commit-reconcile-sym-'));
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    try {
      const { nasRoot, stagingDir, uncStaging, dbPath, roots } = setupRealFsIngestion(tmpDir);
      const { db } = openMediaLibraryDatabase({ dbPath });
      try {
        await migrateDatabase(db, { dbPath });

        // Case 1: destination already has matching file, but reviewed staging file was replaced by a dangling symlink.
        const payload = 'matching-payload-123';
        const src1 = path.join(stagingDir, 'FC2-PPV-6666666.mp4');
        fs.writeFileSync(src1, payload);
        const destDir1 = path.join(nasRoot, 'real-dest');
        fs.mkdirSync(destDir1, { recursive: true });
        fs.writeFileSync(path.join(destDir1, 'FC2-PPV-6666666.mp4'), payload);

        const m1 = await ensureManifestForStagingFile(db, {
          relativePath: 'FC2-PPV-6666666.mp4',
          stagingDir: uncStaging,
          targetRootId: 'nas-main',
          targetSubdir: 'real-dest',
          autoDateSubdir: false,
          roots,
        });
        assert.equal(reviewIngestionManifest(db, { manifestId: m1.id, decision: 'approved' }).ok, true);
        // Replace staging source with a dangling symlink after review
        fs.unlinkSync(src1);
        fs.symlinkSync(path.join(tmpDir, 'missing-target.mp4'), src1);

        const r1 = await commitIngestionManifest(db, {
          manifestId: m1.id,
          roots,
          stagingDir: uncStaging,
          targetSubdir: 'real-dest',
          autoDateSubdir: false,
        });
        assert.equal(r1.ok, false, 'Expected dangling staging symlink to be rejected even when dest matches');
        assert.match(r1.message, /PATH_TRAVERSAL_REJECTED/);

        // Case 2: symlink dest dir pointing outside root already contains matching file ->
        // commit fails AND subsequent reconcile MUST ALSO reject (cannot bypass commit or delete staging source).
        const src2 = path.join(stagingDir, 'FC2-PPV-7777777.mp4');
        fs.writeFileSync(src2, payload);
        fs.writeFileSync(path.join(outsideDir, 'FC2-PPV-7777777.mp4'), payload);
        fs.symlinkSync(outsideDir, path.join(nasRoot, 'sym-dest'), 'dir');

        const m2 = await ensureManifestForStagingFile(db, {
          relativePath: 'FC2-PPV-7777777.mp4',
          stagingDir: uncStaging,
          targetRootId: 'nas-main',
          targetSubdir: 'sym-dest',
          autoDateSubdir: false,
          roots,
        });
        assert.equal(reviewIngestionManifest(db, { manifestId: m2.id, decision: 'approved' }).ok, true);

        const r2 = await commitIngestionManifest(db, {
          manifestId: m2.id,
          roots,
          stagingDir: uncStaging,
          targetSubdir: 'sym-dest',
          autoDateSubdir: false,
        });
        assert.equal(r2.ok, false, 'commit must reject symlink dest dir with existing matching file');

        const rec = await reconcileIngestionManifests(db, {
          roots,
          stagingDir: uncStaging,
        });
        assert.equal(rec.ok, false, 'reconcile must reject symlink dest dir instead of bypassing commit');
        assert.equal(rec.reconciledCount, 0);
        assert.equal(fs.existsSync(src2), true, 'reconcile must not delete staging source when dest escapes root');
        const mediaCount = Number((db.prepare('SELECT COUNT(*) AS c FROM media_files').get() as { c: number }).c);
        assert.equal(mediaCount, 0, 'no media row should be indexed for rejected symlink manifests');
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B1/B4 (cross-platform): inspectContainedFile distinguishes real file, real absence, and dangling/target symlinks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-inspect-contained-'));
    try {
      const baseDir = path.join(tmpDir, 'base');
      fs.mkdirSync(baseDir, { recursive: true });
      const realFile = path.join(baseDir, 'video.mp4');
      fs.writeFileSync(realFile, '12345');

      const present = await inspectContainedFile(baseDir, realFile, defaultIngestionFileOps);
      assert.deepEqual(present, { ok: true, present: true, fileSize: 5 });

      const absent = await inspectContainedFile(baseDir, path.join(baseDir, 'missing.mp4'), defaultIngestionFileOps);
      assert.deepEqual(absent, { ok: true, present: false });

      if (process.platform !== 'win32') {
        const dangling = path.join(baseDir, 'dangling.mp4');
        fs.symlinkSync(path.join(tmpDir, 'nowhere.mp4'), dangling);
        const dangRes = await inspectContainedFile(baseDir, dangling, defaultIngestionFileOps);
        assert.equal(dangRes.ok, false);
        if (!dangRes.ok) assert.equal(dangRes.code, 'PATH_TRAVERSAL_REJECTED');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B2: moveToSafeTrash and checkExistingTarget enforce containment, size binding, and sample checks', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-trash-'));
    try {
      const baseDir = path.join(tmpDir, 'share');
      fs.mkdirSync(baseDir, { recursive: true });
      const fileA = path.join(baseDir, 'clip.mp4');
      const fileB = path.join(baseDir, 'clip-copy.mp4');
      fs.writeFileSync(fileA, 'abcdef123456');
      fs.writeFileSync(fileB, 'abcdef123456');

      await checkExistingTarget(defaultIngestionFileOps, fileA, fileB, 12);
      fs.writeFileSync(fileB, 'abcdef12345X');
      await assert.rejects(
        () => checkExistingTarget(defaultIngestionFileOps, fileA, fileB, 12),
        /EXISTING_TARGET_INCOMPLETE/,
      );

      // Mismatched expectedFileSize -> FILE_CHANGED without moving source
      const changed = await moveToSafeTrash({
        baseDir,
        sourcePath: fileA,
        missingSourceMessage: 'missing',
        moveFailedPrefix: 'failed',
        fileOps: defaultIngestionFileOps,
        now: () => new Date('2026-12-23T00:00:00.000Z'),
        expectedFileSize: 999,
      });
      assert.equal(changed.ok, false);
      if (!changed.ok) assert.equal(changed.code, 'FILE_CHANGED');
      assert.equal(fs.existsSync(fileA), true);

      // Exact expectedFileSize -> moves into .trash cleanly
      const moved = await moveToSafeTrash({
        baseDir,
        sourcePath: fileA,
        missingSourceMessage: 'missing',
        moveFailedPrefix: 'failed',
        fileOps: defaultIngestionFileOps,
        now: () => new Date('2026-12-23T00:00:00.000Z'),
        expectedFileSize: 12,
      });
      assert.equal(moved.ok, true);
      if (moved.ok) {
        assert.equal(moved.fileSize, 12);
        assert.ok(moved.trashRelativePath.startsWith('.trash/'));
        assert.equal(fs.existsSync(moved.trashPath), true);
        assert.equal(fs.existsSync(fileA), false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('B3: normalizeRelativePath, resolveMediaRootPath, and VIDEO_EXTENSIONS preserve exact path semantics with zero node:* imports', () => {
    assert.equal(VIDEO_EXTENSIONS.has('.mp4'), true);
    assert.equal(VIDEO_EXTENSIONS.has('.txt'), false);

    // Zero node:* runtime imports in src/domain/paths.ts
    const pathsSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '..', '..', 'src', 'domain', 'paths.ts'),
      'utf8',
    );
    assert.equal(/['"]node:/.test(pathsSource), false, 'src/domain/paths.ts must stay free of node:* imports');

    assert.equal(normalizeRelativePath('ingested/2026/12').ok, true);
    assert.equal(normalizeRelativePath('', { allowEmpty: true }).ok, true);
    assert.equal(normalizeRelativePath('', { allowEmpty: false }).ok, false);
    const absRes = normalizeRelativePath('/etc/passwd');
    assert.equal(absRes.ok, false);
    if (!absRes.ok) assert.equal(absRes.code, 'PATH_TRAVERSAL_REJECTED');

    const roots: MediaRootConfig[] = [
      { rootId: 'main', label: 'Main', canonicalUncRoot: '  \\\\NAS\\Media  ', enabled: true },
      { rootId: 'off', label: 'Off', canonicalUncRoot: '//NAS/Off', enabled: false },
      { rootId: 'bad', label: 'Bad', canonicalUncRoot: 'C:\\Local', enabled: true },
    ];

    // Preserves case and outer spaces on filename segments per CODING_STANDARDS §3
    const ok = resolveMediaRootPath({
      roots,
      rootId: 'main',
      relativePath: '2026/ LeadSpace.MP4 ',
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.canonicalRoot, '//NAS/Media');
      assert.equal(ok.path, '//NAS/Media/2026/ LeadSpace.MP4 ');
      assert.equal(ok.normalizedRelativePath, '2026/ LeadSpace.MP4 ');
    }

    const unmapped = resolveMediaRootPath({ roots, rootId: 'unknown', relativePath: 'a.mp4' });
    assert.equal(unmapped.ok, false);
    if (!unmapped.ok) assert.equal(unmapped.code, 'UNMAPPED_ROOT');

    const disabled = resolveMediaRootPath({ roots, rootId: 'off', relativePath: 'a.mp4' });
    assert.equal(disabled.ok, false);
    if (!disabled.ok) assert.equal(disabled.code, 'DISABLED_ROOT');

    const dbDisabled = resolveMediaRootPath({ roots, rootId: 'main', relativePath: 'a.mp4', dbRootEnabled: 0 });
    assert.equal(dbDisabled.ok, false);
    if (!dbDisabled.ok) assert.equal(dbDisabled.code, 'DISABLED_ROOT');

    const badRoot = resolveMediaRootPath({ roots, rootId: 'bad', relativePath: 'a.mp4' });
    assert.equal(badRoot.ok, false);
    if (!badRoot.ok) assert.equal(badRoot.code, 'INVALID_UNC_ROOT');

    const emptyRel = resolveMediaRootPath({ roots, rootId: 'main', relativePath: '   ' });
    assert.equal(emptyRel.ok, false);
    if (!emptyRel.ok) assert.equal(emptyRel.code, 'INVALID_RELATIVE_PATH');

    const traversal = resolveMediaRootPath({ roots, rootId: 'main', relativePath: '../secret.mp4' });
    assert.equal(traversal.ok, false);
    if (!traversal.ok) assert.equal(traversal.code, 'PATH_TRAVERSAL_REJECTED');
  });

  it('B6: keeps normalizePath internal and enforces strict path kinds across public entry points', () => {
    assert.equal('normalizePath' in pathsModule, false, 'normalizePath must remain internal to src/domain/paths.ts');

    // normalizeUncRoot: only UNC
    assert.equal(normalizeUncRoot('//NAS/Media').ok, true);
    assert.equal(normalizeUncRoot('C:/Media').ok, false);
    assert.equal(normalizeUncRoot('/tmp/media').ok, false);
    assert.equal(normalizeUncRoot('ingested').ok, false);

    // normalizeAbsolutePath: UNC, drive, or POSIX root; rejects relative & empty
    assert.equal(normalizeAbsolutePath('//NAS/Media').ok, true);
    assert.equal(normalizeAbsolutePath('C:/Media').ok, true);
    assert.equal(normalizeAbsolutePath('/tmp/staging').ok, true);
    assert.equal(normalizeAbsolutePath('ingested/2026').ok, false);
    assert.equal(normalizeAbsolutePath('').ok, false);

    // joinRelativePath & joinContainedPath: enforce kind boundaries
    assert.deepEqual(joinRelativePath('', '2026/12', 'a.mp4'), { ok: true, path: '2026/12/a.mp4' });
    assert.equal(joinRelativePath('/abs', 'a.mp4').ok, false);
    assert.equal(joinRelativePath('C:/abs', 'a.mp4').ok, false);
    assert.equal(joinContainedPath('relative/base', 'a.mp4').ok, false);
    assert.deepEqual(joinContainedPath('//NAS/Media', '2026', 'a.mp4'), {
      ok: true,
      path: '//NAS/Media/2026/a.mp4',
    });

    // isNetworkSharePath: catches both valid and malformed network-prefixed strings
    assert.equal(isNetworkSharePath('\\\\NAS\\Share\\library.sqlite3'), true);
    assert.equal(isNetworkSharePath('//NAS/Share/library.sqlite3'), true);
    assert.equal(isNetworkSharePath('  //  '), true);
    assert.equal(isNetworkSharePath('  \\\\bad  '), true);
    assert.equal(isNetworkSharePath('C:\\Users\\demo\\library.sqlite3'), false);
    assert.equal(isNetworkSharePath('/tmp/library.sqlite3'), false);
  });

  it('B7 (R1 regression): preserves TagStudio importer and inventory unmapped reason codes for absolute, empty, and traversal paths', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ts-reasons-'));
    try {
      const srcDbPath = path.join(tmpDir, 'ts_library.sqlite');
      const targetDbPath = path.join(tmpDir, 'library.sqlite3');
      const srcDb = new DatabaseSync(srcDbPath);
      try {
        srcDb.exec(`
          CREATE TABLE entries (id INTEGER PRIMARY KEY, path TEXT, filename TEXT, suffix TEXT);
          CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT, shorthand TEXT, is_category INTEGER);
          CREATE TABLE tag_aliases (id INTEGER PRIMARY KEY, name TEXT, tag_id INTEGER);
          CREATE TABLE tag_parents (parent_id INTEGER, child_id INTEGER);
          CREATE TABLE tag_entries (tag_id INTEGER, entry_id INTEGER);
          CREATE TABLE text_fields (id INTEGER PRIMARY KEY, entry_id INTEGER, name TEXT, value TEXT, is_multiline INTEGER, position INTEGER);
          CREATE TABLE datetime_fields (id INTEGER PRIMARY KEY, entry_id INTEGER, name TEXT, value TEXT, position INTEGER);
          INSERT INTO entries (id, path, filename, suffix) VALUES
            (1, 'C:/Videos/abs.mp4', 'abs.mp4', 'mp4'),
            (2, '', '', ''),
            (3, '../escape.mp4', 'escape.mp4', 'mp4'),
            (4, 'ok/clip.mp4', 'clip.mp4', 'mp4');
        `);
      } finally {
        srcDb.close();
      }

      const inv = inventoryTagStudioDatabase(srcDbPath);
      const invReasons = new Map(inv.pathMapping.unmappedOrInvalidPaths.map((x) => [x.entryId, x.reason]));
      assert.equal(invReasons.get(1), 'INVALID_PATH');
      assert.equal(invReasons.get(2), 'INVALID_PATH');
      assert.equal(invReasons.get(3), 'PATH_TRAVERSAL_REJECTED');

      const imp = await importTagStudioDatabase({
        sourceDbPath: srcDbPath,
        targetDbPath,
        mode: 'dry-run',
        canonicalUncRoot: '//NAS/Media',
      });
      const impReasons = new Map(imp.unmappedEntries.map((x) => [x.sourceEntryId, x.reason]));
      assert.equal(impReasons.get(1), 'INVALID_RELATIVE_PATH');
      assert.equal(impReasons.get(2), 'INVALID_RELATIVE_PATH');
      assert.equal(impReasons.get(3), 'PATH_TRAVERSAL_REJECTED');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
