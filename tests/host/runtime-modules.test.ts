import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { migrateDatabase, openMediaLibraryDatabase } from '../../src/db/schema.ts';
import { DatabaseLifecycle } from '../../src/runtime/database-lifecycle.ts';
import { ExecutionLocks } from '../../src/runtime/execution-locks.ts';
import {
  DEFAULT_M1_ROOT_ID,
  MediaPathsConfig,
  PLACEHOLDER_UNC_ROOT,
} from '../../src/runtime/media-paths-config.ts';
import { NativeMediaActions } from '../../src/runtime/native-media-actions.ts';
import {
  MediaLibraryService,
  MediaLibrarySpikeService,
} from '../../src/spike-service.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('src/runtime/media-paths-config.ts', () => {
  it('unifies //NAS/MediaTest placeholder validation, reactive getters, and normalizePath boundaries', () => {
    const dir = makeTmpDir('dsh-rt-config-');
    let uncRoot = '  \\\\NAS\\MediaTest\\  ';
    let stagingDir = '';
    let targetSubdir = '  ingested\\2026  ';

    const config = new MediaPathsConfig({
      spikeOverridePath: path.join(dir, 'm1-spike.json'),
      configuredUncRoot: () => uncRoot,
      configuredStagingDir: () => stagingDir,
      configuredTargetSubdir: () => targetSubdir,
    });

    const placeholderRes = config.resolveStagingDir();
    assert.equal(placeholderRes.ok, false);
    assert.equal(placeholderRes.isPlaceholderUnc, true);
    assert.equal(placeholderRes.stagingDir, `${PLACEHOLDER_UNC_ROOT}/temp`);
    assert.throws(() => config.requireStagingDir(), /Staging directory is not configured/);

    // Explicit stagingDir overrides placeholder uncRoot cleanly while preserving exact case.
    stagingDir = '  \\\\SynologyNAS\\Incoming\\TempQueue\\  ';
    const explicitRes = config.resolveStagingDir();
    assert.equal(explicitRes.ok, true);
    assert.equal(explicitRes.isPlaceholderUnc, false);
    assert.equal(explicitRes.stagingDir, '//SynologyNAS/Incoming/TempQueue');
    assert.equal(config.requireStagingDir(), '//SynologyNAS/Incoming/TempQueue');

    // Clearing stagingDir and setting a real uncRoot derives <uncRoot>/temp.
    stagingDir = '';
    uncRoot = '  \\\\192.168.1.50\\MediaVault\\  ';
    const derivedRes = config.resolveStagingDir();
    assert.equal(derivedRes.ok, true);
    assert.equal(derivedRes.isPlaceholderUnc, false);
    assert.equal(derivedRes.stagingDir, '//192.168.1.50/MediaVault/temp');

    // Relative targetSubdir normalizes separators; invalid absolute/drive passes raw trimmed value for downstream rejection.
    assert.equal(config.getIngestionTargetSubdir(), 'ingested/2026');
    targetSubdir = '  /absolute/escape  ';
    assert.equal(config.getIngestionTargetSubdir(), '/absolute/escape');
  });

  it('respects explicit allowlist precedence and DB media_roots fallback', () => {
    const dir = makeTmpDir('dsh-rt-roots-');
    const overridePath = path.join(dir, 'm1-spike.json');
    fs.writeFileSync(
      overridePath,
      JSON.stringify({ uncRoot: '\\\\NasOverride\\Library' }),
      'utf8',
    );

    const configWithOverride = new MediaPathsConfig({
      spikeOverridePath: overridePath,
      configuredUncRoot: '\\\\Ignored\\Share',
    });
    const snap = configWithOverride.getEffectiveRootsAndItems();
    assert.equal(snap.activeUncRoot, '//NasOverride/Library');
    assert.equal(snap.hasRootAllowlistOverride, false);

    // Secondary DB root keeps its own canonical_unc_root instead of inheriting default root.
    const secondary = configWithOverride.resolveEffectiveRootsForDbMediaRow({
      root_id: 'nas-secondary',
      root_label: 'Secondary Share',
      db_unc_root: '//NAS/Secondary',
      root_enabled: 1,
    });
    assert.equal(secondary[0]?.canonicalUncRoot, '//NAS/Secondary');
    assert.equal(secondary[0]?.enabled, true);

    // Default DB root adopts configured non-placeholder activeUncRoot and honors disabled flag.
    const disabledMain = configWithOverride.resolveEffectiveRootsForDbMediaRow({
      root_id: DEFAULT_M1_ROOT_ID,
      root_label: 'Main',
      db_unc_root: '//NAS/OldMain',
      root_enabled: 0,
    });
    assert.equal(disabledMain[0]?.canonicalUncRoot, '//NasOverride/Library');
    assert.equal(disabledMain[0]?.enabled, false);
  });
});

describe('src/runtime/execution-locks.ts', () => {
  it('enforces process-wide file lock across instances/DBs and mutual exclusion with staging manifest ops', async () => {
    const dir = makeTmpDir('dsh-rt-locks-');
    const dbA = path.join(dir, 'a', 'library.sqlite3');
    const dbB = path.join(dir, 'b', 'library.sqlite3');
    const now = () => new Date('2026-04-01T00:00:00.000Z');
    const locksA1 = new ExecutionLocks({ localDatabasePath: dbA, now });
    const locksA2 = new ExecutionLocks({ localDatabasePath: dbA, now });
    const locksB = new ExecutionLocks({ localDatabasePath: dbB, now });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let enteredFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirst = resolve;
    });

    type LockRes = { readonly ok: true } | { readonly ok: false; readonly msg: string };

    const first = locksA1.acquireFileLock<LockRes>(
      'media:1',
      'Moving #1...',
      (msg) => ({ ok: false, msg }),
      async () => {
        enteredFirst();
        await firstGate;
        return { ok: true };
      },
    );
    await firstEntered;

    try {
      // Same DB sees staging-delete busy message; different DB does not see staging-delete message
      // but STILL cannot acquire the Host-wide file execution lock.
      assert.equal(locksA2.getStagingDeleteBusyMessage(), 'Moving #1...');
      assert.equal(locksB.getStagingDeleteBusyMessage(), null);

      const blockedSameDb = await locksA2.acquireFileLock<LockRes>(
        'media:2',
        'Moving #2...',
        (msg) => ({ ok: false, msg }),
        async () => ({ ok: true }),
      );
      assert.equal(blockedSameDb.ok, false);

      const blockedOtherDb = await locksB.acquireFileLock<LockRes>(
        'media:3',
        'Moving #3...',
        (msg) => ({ ok: false, msg }),
        async () => ({ ok: true }),
      );
      assert.equal(blockedOtherDb.ok, false);
    } finally {
      releaseFirst();
      await first;
    }

    assert.equal(locksA2.getStagingDeleteBusyMessage(), null);

    // trackStagingOp blocks acquireFileLock on same DB and cleans up on throw.
    let releaseOp!: () => void;
    const opGate = new Promise<void>((resolve) => {
      releaseOp = resolve;
    });
    let enteredOp!: () => void;
    const opEntered = new Promise<void>((resolve) => {
      enteredOp = resolve;
    });

    const failingOp = locksA1
      .trackStagingOp(async () => {
        enteredOp();
        await opGate;
        throw new Error('boom');
      })
      .catch(() => 'caught');
    await opEntered;

    const blockedByStagingOp = await locksA2.acquireFileLock<LockRes>(
      'media:4',
      'Deleting #4...',
      (msg) => ({ ok: false, msg }),
      async () => ({ ok: true }),
    );
    assert.equal(blockedByStagingOp.ok, false);

    releaseOp();
    assert.equal(await failingOp, 'caught');

    const afterCleanup = await locksA2.acquireFileLock<LockRes>(
      'media:4',
      'Deleting #4...',
      (msg) => ({ ok: false, msg }),
      async () => ({ ok: true }),
    );
    assert.equal(afterCleanup.ok, true);
  });
});

describe('src/runtime/database-lifecycle.ts', () => {
  it('keeps withReadOnlyDb strictly side-effect-free on missing DB and enforces READ_ONLY_DEGRADED on future schema', async () => {
    const dir = makeTmpDir('dsh-rt-lifecycle-');
    const dbPath = path.join(dir, 'nested', 'library.sqlite3');
    const now = () => new Date('2026-04-01T12:00:00.000Z');
    const backupSettings = {
      getAutoDailyBackup: () => false,
      getNasBackupDir: () => '',
      getBackupRetentionCount: () => 5,
      getPreMigrateRetentionCount: () => 3,
    };

    const lifecycle = new DatabaseLifecycle({
      dbPath,
      now,
      backupSettings,
      getLiveTaskIds: () => [],
    });

    const missingVal = lifecycle.withReadOnlyDb(
      () => 'opened',
      () => 'missing',
    );
    assert.equal(missingVal, 'missing');
    assert.equal(fs.existsSync(dbPath), false);
    assert.equal(fs.existsSync(path.dirname(dbPath)), false);

    // Initialize creates & migrates DB cleanly.
    await lifecycle.initialize();
    assert.equal(lifecycle.isDegraded(), false);
    assert.equal(fs.existsSync(dbPath), true);

    // Reopen with lower supportedMaxVersion -> READ_ONLY_DEGRADED.
    const degradedLifecycle = new DatabaseLifecycle({
      dbPath,
      supportedMaxVersion: 1,
      now,
      backupSettings,
      getLiveTaskIds: () => [],
    });
    await degradedLifecycle.initialize();
    assert.equal(degradedLifecycle.isDegraded(), true);

    const writeRes = await degradedLifecycle.withWriteDb(() => ({ ok: true as const }));
    assert.equal(writeRes.ok, false);
    if (!writeRes.ok) {
      assert.equal(writeRes.code, 'READ_ONLY_DEGRADED');
    }

    const ops = await degradedLifecycle.getOpsStatus();
    assert.equal(ops.degradedState.degraded, true);
    const report = await degradedLifecycle.exportMappingReport({ format: 'json' });
    assert.equal(report.ok, true);
  });
});

describe('src/runtime/native-media-actions.ts', () => {
  it('propagates probeTimeoutMs, validates staging containment, and persists probe status in healthy mode only', async () => {
    const dir = makeTmpDir('dsh-rt-native-');
    const dbPath = path.join(dir, 'library.sqlite3');
    const now = () => new Date('2026-04-01T12:00:00.000Z');
    const config = new MediaPathsConfig({
      spikeOverridePath: path.join(dir, 'm1-spike.json'),
      configuredUncRoot: '\\\\SynologyNAS\\MediaLib',
      configuredStagingDir: '\\\\SynologyNAS\\MediaLib\\temp',
      probeTimeoutMs: () => 1234,
      autoDailyBackup: false,
    });
    const lifecycle = new DatabaseLifecycle({
      dbPath,
      now,
      backupSettings: config,
      getLiveTaskIds: () => [],
    });
    await lifecycle.initialize();

    const { db } = openMediaLibraryDatabase({ dbPath });
    let mediaId = 0;
    try {
      const createdAt = now().toISOString();
      db.prepare(
        `INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
         VALUES (?, ?, ?, 1, ?)`,
      ).run(DEFAULT_M1_ROOT_ID, 'Main', '//SynologyNAS/MediaLib', createdAt);
      const inserted = db
        .prepare(
          `INSERT INTO media_files (root_id, relative_path, filename, extension, added_at, status)
           VALUES (?, ?, ?, '.mp4', ?, 'indexed')`,
        )
        .run(DEFAULT_M1_ROOT_ID, 'movies/demo.mp4', 'demo.mp4', createdAt);
      mediaId = Number(inserted.lastInsertRowid);
    } finally {
      db.close();
    }

    const observedTimeouts: number[] = [];
    const openedPaths: string[] = [];
    const actions = new NativeMediaActions({
      config,
      lifecycle,
      fileProbe: async (target, timeoutMs) => {
        observedTimeouts.push(timeoutMs);
        if (target.endsWith('offline.mp4')) {
          return { ok: false, code: 'NAS_OFFLINE_OR_TIMEOUT', message: 'timeout' };
        }
        return { ok: true };
      },
      opener: {
        openPath: async (p) => {
          openedPaths.push(p);
        },
        revealPath: async (p) => {
          openedPaths.push(`reveal:${p}`);
        },
      },
    });

    const openRes = await actions.openMedia(String(mediaId));
    assert.equal(openRes.ok, true);
    assert.equal(openRes.resolvedUncPath, '//SynologyNAS/MediaLib/movies/demo.mp4');
    assert.deepEqual(observedTimeouts, [1234]);
    assert.deepEqual(openedPaths, ['//SynologyNAS/MediaLib/movies/demo.mp4']);

    const badStaging = await actions.openStagingFile({ relativePath: '../escape.mp4' });
    assert.equal(badStaging.ok, false);
    assert.equal(badStaging.code, 'PATH_TRAVERSAL_REJECTED');

    const nonVideo = await actions.openStagingFile({ relativePath: 'notes.txt' });
    assert.equal(nonVideo.ok, false);
    assert.equal(nonVideo.code, 'PATH_TRAVERSAL_REJECTED');

    const offlineStaging = await actions.openStagingFile({ relativePath: 'offline.mp4' });
    assert.equal(offlineStaging.ok, false);
    assert.equal(offlineStaging.code, 'NAS_OFFLINE_OR_TIMEOUT');
    assert.deepEqual(observedTimeouts, [1234, 1234]);

    // Placeholder uncRoot with no stagingDir returns INVALID_UNC_ROOT.
    const placeholderConfig = new MediaPathsConfig({
      spikeOverridePath: path.join(dir, 'placeholder-spike.json'),
      configuredUncRoot: PLACEHOLDER_UNC_ROOT,
      configuredStagingDir: '',
    });
    const placeholderActions = new NativeMediaActions({
      config: placeholderConfig,
      lifecycle,
      fileProbe: async () => ({ ok: true }),
      opener: { openPath: async () => {}, revealPath: async () => {} },
    });
    const placeholderStaging = await placeholderActions.openStagingFile({ relativePath: 'clip.mp4' });
    assert.equal(placeholderStaging.ok, false);
    assert.equal(placeholderStaging.code, 'INVALID_UNC_ROOT');
  });
});

describe('Issue #109 B1: all 22 write RPCs return READ_ONLY_DEGRADED in degraded mode', () => {
  it('exports MediaLibraryService alias and blocks all 22 write RPCs with READ_ONLY_DEGRADED', async () => {
    assert.equal(MediaLibraryService, MediaLibrarySpikeService);

    const dir = makeTmpDir('dsh-rt-b1-');
    const dbPath = path.join(dir, 'library.sqlite3');

    // Initialize current schema first, then reopen with supportedMaxVersion: 1 to enter READ_ONLY_DEGRADED.
    const initSvc = new MediaLibrarySpikeService({
      baseDir: dir,
      dbPath,
      configuredUncRoot: '\\\\SynologyNAS\\Vault',
      configuredStagingDir: '\\\\SynologyNAS\\Vault\\temp',
      autoDailyBackup: false,
    });
    await initSvc.initialize();

    const degraded = new MediaLibrarySpikeService({
      baseDir: dir,
      dbPath,
      configuredUncRoot: '\\\\SynologyNAS\\Vault',
      configuredStagingDir: '\\\\SynologyNAS\\Vault\\temp',
      supportedMaxVersion: 1,
      autoDailyBackup: false,
    });
    await degraded.initialize();
    assert.equal((await degraded.getOpsStatus()).degradedState.degraded, true);

    // 1..8: Tag & media-tag mutations
    const r1 = await degraded.createTag({ name: 'test-tag' });
    assert.equal(r1.ok, false);
    if (!r1.ok) assert.equal(r1.code, 'READ_ONLY_DEGRADED');

    const r2 = await degraded.renameTag({ tagId: 1, name: 'renamed', expectedRevision: 1 });
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.code, 'READ_ONLY_DEGRADED');

    const r3 = await degraded.addAlias({ tagId: 1, alias: 'a', expectedRevision: 1 });
    assert.equal(r3.ok, false);
    if (!r3.ok) assert.equal(r3.code, 'READ_ONLY_DEGRADED');

    const r4 = await degraded.removeAlias({ tagId: 1, alias: 'a', expectedRevision: 1 });
    assert.equal(r4.ok, false);
    if (!r4.ok) assert.equal(r4.code, 'READ_ONLY_DEGRADED');

    const r5 = await degraded.setMediaTags({ mediaIds: ['1'], addTagIds: [1] });
    assert.equal(r5.ok, false);
    if (!r5.ok) assert.equal(r5.code, 'READ_ONLY_DEGRADED');

    const r6 = await degraded.mergeTags({
      sourceTagId: 1,
      targetTagId: 2,
      expectedSourceRevision: 1,
      expectedTargetRevision: 1,
    });
    assert.equal(r6.ok, false);
    if (!r6.ok) assert.equal(r6.code, 'READ_ONLY_DEGRADED');

    const r7 = await degraded.archiveTag({ tagId: 1, expectedRevision: 1 });
    assert.equal(r7.ok, false);
    if (!r7.ok) assert.equal(r7.code, 'READ_ONLY_DEGRADED');

    const r8 = await degraded.restoreTag({ tagId: 1, expectedRevision: 1 });
    assert.equal(r8.ok, false);
    if (!r8.ok) assert.equal(r8.code, 'READ_ONLY_DEGRADED');

    // 9: TagStudio import
    const r9 = await degraded.importTagStudioCopy({ sourceDbPath: path.join(dir, 'ts.sqlite') });
    assert.equal(r9.ok, false);
    assert.match(r9.message, /READ_ONLY_DEGRADED/);

    // 10..15: Ingestion & staging mutations
    const r10 = await degraded.scanStagingFiles();
    assert.equal(r10.ok, false);
    assert.match(r10.error ?? '', /READ_ONLY_DEGRADED/);

    const r11 = await degraded.fetchIngestionMetadata({ manifestId: 1 });
    assert.equal(r11.ok, false);
    assert.match(r11.reason, /READ_ONLY_DEGRADED/);

    const r12 = await degraded.reviewIngestion({ manifestId: 1, decision: 'approved' });
    assert.equal(r12.ok, false);
    assert.equal(r12.code, 'READ_ONLY_DEGRADED');

    const r13 = await degraded.commitIngestion({ manifestId: 1 });
    assert.equal(r13.ok, false);
    assert.equal(r13.code, 'READ_ONLY_DEGRADED');

    const r14 = await degraded.reconcileIngestion();
    assert.equal(r14.ok, false);
    assert.match(r14.errors.join(' '), /READ_ONLY_DEGRADED/);

    const r15 = await degraded.deleteStagingFile({ relativePath: 'clip.mp4', expectedFileSize: 100 });
    assert.equal(r15.ok, false);
    assert.equal(r15.code, 'READ_ONLY_DEGRADED');

    // 16..19: Performer mutations
    const r16 = await degraded.upsertPerformerAlias({ rawAlias: 'Actor A', tagId: 1 });
    assert.equal(r16.ok, false);
    assert.equal(r16.code, 'READ_ONLY_DEGRADED');

    const r17 = await degraded.deletePerformerAlias({ aliasId: 1 });
    assert.equal(r17.ok, false);
    assert.equal(r17.code, 'READ_ONLY_DEGRADED');

    const r18 = await degraded.resolvePerformerReview({ reviewId: 1, mode: 'skip' });
    assert.equal(r18.ok, false);
    assert.equal(r18.code, 'READ_ONLY_DEGRADED');

    const r19 = await degraded.promotePerformerTagToManual({ mediaId: '1', tagId: 1 });
    assert.equal(r19.ok, false);
    assert.equal(r19.code, 'READ_ONLY_DEGRADED');

    // 20: Backfill mutation
    const r20 = await degraded.applyMediaBackfill({
      mediaId: '1',
      expectedRevision: 1,
      addTagIds: [],
      addTagNames: [],
      performerDecisions: [],
    });
    assert.equal(r20.ok, false);
    if (!r20.ok) assert.equal(r20.code, 'READ_ONLY_DEGRADED');

    // 21..22: Indexed media file operations
    const r21 = await degraded.moveMedia({
      mediaId: '1',
      targetSubdir: 'archive',
      expectedRevision: 1,
    });
    assert.equal(r21.ok, false);
    assert.equal(r21.code, 'READ_ONLY_DEGRADED');

    const r22 = await degraded.deleteMedia({ mediaId: '1', expectedRevision: 1 });
    assert.equal(r22.ok, false);
    assert.equal(r22.code, 'READ_ONLY_DEGRADED');
  });

  it('resolves roots and stagingDir from one post-initialization snapshot during commitIngestion and reconcileIngestion', async () => {
    // 1. commitIngestion: uncRoot flips during startup initialization
    const commitDir = makeTmpDir('dsh-rt-commit-snap-');
    const commitDbPath = path.join(commitDir, 'library.sqlite');
    const { db: seedCommitDb } = openMediaLibraryDatabase({ dbPath: commitDbPath });
    try {
      await migrateDatabase(seedCommitDb);
      seedCommitDb.prepare(
        `INSERT OR IGNORE INTO media_roots (id, name, canonical_unc_root, enabled, created_at) VALUES (?, ?, ?, 1, ?)`,
      ).run(DEFAULT_M1_ROOT_ID, 'Primary', '//NAS/New', '2026-04-01T00:00:00.000Z');
      seedCommitDb.prepare(
        `INSERT INTO ingestion_manifests (
          source_id, temp_path, target_root_id, target_relative_path, filename,
          catalog_number, title, media_date, checksum_sha256, file_size,
          state, review_decision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'file:a.mp4',
        '//NAS/New/temp/a.mp4',
        DEFAULT_M1_ROOT_ID,
        'ingested/a.mp4',
        'a.mp4',
        'FC2-PPV-123456',
        'Sample A',
        '2026-04-01',
        'deadbeef',
        128,
        'reviewed',
        'approved',
        '2026-04-01T00:00:00.000Z',
        '2026-04-01T00:00:00.000Z',
      );
    } finally {
      seedCommitDb.close();
    }

    let commitUncRoot = '//NAS/Old';
    const commitRenames: Array<{ readonly src: string; readonly dest: string }> = [];
    const commitFiles = new Set<string>(['//NAS/New/temp/a.mp4']);
    const commitService = new MediaLibrarySpikeService({
      baseDir: commitDir,
      dbPath: commitDbPath,
      configuredUncRoot: () => commitUncRoot,
      configuredTargetSubdir: 'ingested',
      ingestionFileOps: {
        exists: (p) => commitFiles.has(p),
        statSize: () => 128,
        sha256: () => 'deadbeef',
        readRange: () => Buffer.from('sample'),
        ensureDir: () => {},
        rename: (src, dest) => {
          commitRenames.push({ src, dest });
          commitFiles.delete(src);
          commitFiles.add(dest);
        },
        copyFile: () => {},
        removeFile: (p) => { commitFiles.delete(p); },
      },
    });
    const origCommitInit = commitService.lifecycle.initialize.bind(commitService.lifecycle);
    commitService.lifecycle.initialize = async () => {
      await origCommitInit();
      commitUncRoot = '//NAS/New';
    };

    const commitRes = await commitService.commitIngestion({ manifestId: 1 });
    assert.equal(commitRes.ok, true);
    assert.deepEqual(commitRenames, [{ src: '//NAS/New/temp/a.mp4', dest: '//NAS/New/ingested/2026/04/a.mp4' }]);

    // 2. reconcileIngestion: uncRoot flips during startup initialization
    const reconcileDir = makeTmpDir('dsh-rt-reconcile-snap-');
    const reconcileDbPath = path.join(reconcileDir, 'library.sqlite');
    const { db: seedReconcileDb } = openMediaLibraryDatabase({ dbPath: reconcileDbPath });
    try {
      await migrateDatabase(seedReconcileDb);
      seedReconcileDb.prepare(
        `INSERT OR IGNORE INTO media_roots (id, name, canonical_unc_root, enabled, created_at) VALUES (?, ?, ?, 1, ?)`,
      ).run(DEFAULT_M1_ROOT_ID, 'Primary', '//NAS/New', '2026-04-02T00:00:00.000Z');
      seedReconcileDb.prepare(
        `INSERT INTO ingestion_manifests (
          source_id, temp_path, target_root_id, target_relative_path, filename,
          catalog_number, title, media_date, checksum_sha256, file_size,
          state, review_decision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'file:b.mp4',
        '//NAS/New/temp/b.mp4',
        DEFAULT_M1_ROOT_ID,
        'ingested/b.mp4',
        'b.mp4',
        'FC2-PPV-654321',
        'Sample B',
        '2026-04-02',
        'cafebabe',
        256,
        'moving',
        'approved',
        '2026-04-02T00:00:00.000Z',
        '2026-04-02T00:00:00.000Z',
      );
    } finally {
      seedReconcileDb.close();
    }

    let reconcileUncRoot = '//NAS/Old';
    const checkedPaths: string[] = [];
    const reconcileFiles = new Set<string>(['//NAS/New/ingested/b.mp4']);
    const reconcileService = new MediaLibrarySpikeService({
      baseDir: reconcileDir,
      dbPath: reconcileDbPath,
      configuredUncRoot: () => reconcileUncRoot,
      configuredTargetSubdir: 'ingested',
      ingestionFileOps: {
        exists: (p) => {
          checkedPaths.push(p);
          return reconcileFiles.has(p);
        },
        statSize: () => 256,
        sha256: () => 'cafebabe',
        readRange: () => Buffer.from('sample-b'),
        ensureDir: () => {},
        rename: () => {},
        copyFile: () => {},
        removeFile: (p) => { reconcileFiles.delete(p); },
      },
    });
    const origReconcileInit = reconcileService.lifecycle.initialize.bind(reconcileService.lifecycle);
    reconcileService.lifecycle.initialize = async () => {
      await origReconcileInit();
      reconcileUncRoot = '//NAS/New';
    };

    const reconcileRes = await reconcileService.reconcileIngestion();
    assert.equal(reconcileRes.ok, true);
    assert.equal(reconcileRes.movedNotIndexedFixed, 1);
    assert.equal(checkedPaths.some((p) => p.includes('//NAS/Old')), false);
    assert.equal(checkedPaths.includes('//NAS/New/ingested/b.mp4'), true);
  });

  it('Issue #150 B2: NativeMediaActions resolves media targets through DatabaseLifecycle.withReadOnlyDb instead of opening raw connections', async () => {
    const dir = makeTmpDir('dsh-rt-native-ro-');
    const dbPath = path.join(dir, 'library.sqlite3');
    const { db } = openMediaLibraryDatabase({ dbPath });
    try {
      await migrateDatabase(db, { dbPath });
      db.prepare(
        `INSERT INTO media_roots (id, name, canonical_unc_root, enabled, created_at)
         VALUES ('nas-main', 'NAS', '//NAS/Media', 1, '2026-12-01T00:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO media_files (id, root_id, relative_path, filename, extension, status, revision)
         VALUES (1, 'nas-main', '2026/a.mp4', 'a.mp4', 'mp4', 'indexed', 1)`,
      ).run();
    } finally {
      db.close();
    }

    const config = new MediaPathsConfig({
      spikeOverridePath: path.join(dir, 'm1-spike.json'),
      configuredUncRoot: '//NAS/Media',
    });
    const lifecycle = new DatabaseLifecycle({
      dbPath,
      now: () => new Date('2026-12-01T00:00:00.000Z'),
      backupSettings: config,
      getLiveTaskIds: () => [],
    });

    let readOnlyCalls = 0;
    const origWithReadOnly = lifecycle.withReadOnlyDb.bind(lifecycle);
    lifecycle.withReadOnlyDb = ((fn: Parameters<typeof origWithReadOnly>[0], onMissing: Parameters<typeof origWithReadOnly>[1]) => {
      readOnlyCalls += 1;
      return origWithReadOnly(fn, onMissing);
    }) as typeof lifecycle.withReadOnlyDb;

    const nativeActions = new NativeMediaActions({
      config,
      lifecycle,
      fileProbe: async () => ({ ok: true }),
    });
    const res = await nativeActions.probeMedia('1');
    assert.equal(res.ok, true);
    assert.equal(res.resolvedUncPath, '//NAS/Media/2026/a.mp4');
    assert.equal(readOnlyCalls, 1, 'NativeMediaActions must resolve media targets via lifecycle.withReadOnlyDb');
  });
});
