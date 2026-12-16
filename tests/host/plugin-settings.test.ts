import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Context, type Volatile } from '@deepseek-ai/cordis';
import {
  SETTINGS_FIELDS,
  SETTINGS_FIELD_KEYS,
  buildSettingsMutationOps,
  readSettingsDraft,
  validateSettingsDraft,
  type SettingsFieldKey,
} from '../../src/client/ui/settings-model.ts';
import { Config } from '../../src/config.ts';
import { defaultIngestionFileOps, type IngestionFileOps } from '../../src/ingestion/index.ts';
import type { MediaLibraryRemote as MediaLibraryRemoteType } from '../../src/remote.ts';
import { MediaLibrarySpikeService, type FileProbeResult } from '../../src/spike-service.ts';

function makeVolatile<T>(initial: T): { ref: Volatile<T>; set(next: T): void } {
  let current = initial;
  const ref = {
    get: () => current,
    subscribe: () => () => {},
  } as unknown as Volatile<T>;
  return {
    ref,
    set(next: T) {
      current = next;
    },
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Plugin Settings Config Schema (B1 / B4)', () => {
  it('marks all 19 editable fields as volatile and keeps dataDir non-volatile', () => {
    const dict = Config.dict as Record<string, { meta?: { volatile?: boolean } }>;
    const allSchemaKeys = Object.keys(dict).sort();
    const expectedAllKeys = [...SETTINGS_FIELD_KEYS, 'dataDir'].sort();
    assert.deepEqual(allSchemaKeys, expectedAllKeys);
    assert.equal(SETTINGS_FIELD_KEYS.length, 19);

    for (const key of SETTINGS_FIELD_KEYS) {
      assert.equal(
        Boolean(dict[key]?.meta?.volatile),
        true,
        `Expected Config.${key} to be volatile`,
      );
    }
    assert.equal(
      Boolean(dict.dataDir?.meta?.volatile),
      false,
      'Expected Config.dataDir to remain non-volatile',
    );
  });
});

describe('Pure Settings Model (B2 / B3 / B5)', () => {
  it('excludes dataDir and covers all 19 volatile fields across 3 groups', () => {
    const keys = SETTINGS_FIELDS.map((field) => field.key);
    assert.equal(keys.length, 19);
    assert.equal(keys.includes('dataDir' as SettingsFieldKey), false);
    assert.deepEqual(
      SETTINGS_FIELDS.filter((f) => f.group === 'pathsIngestion').map((f) => f.key),
      [
        'uncRoot',
        'stagingDir',
        'ingestionTargetSubdir',
        'ingestionAutoDateSubdir',
        'allowCrossDeviceCopy',
        'nasBackupDir',
        'tagstudioCopyPath',
      ],
    );
    assert.deepEqual(
      SETTINGS_FIELDS.filter((f) => f.group === 'metadata').map((f) => f.key),
      [
        'cmadbBaseUrl',
        'ppvdbBaseUrl',
        'avWikiBaseUrl',
        'cmadbCookie',
        'ppvdbCookie',
        'fc2DefaultTags',
        'avWikiDefaultTags',
        'metadataTagBlacklist',
      ],
    );
    assert.deepEqual(
      SETTINGS_FIELDS.filter((f) => f.group === 'backupProbe').map((f) => f.key),
      ['autoDailyBackup', 'backupRetentionCount', 'preMigrateRetentionCount', 'probeTimeoutMs'],
    );
  });

  it('emits incremental set ops only for changed touched fields and never pins untouched defaults', () => {
    const base = {
      uncRoot: '\\\\NAS\\MediaTest',
      stagingDir: '',
      ingestionTargetSubdir: 'ingested',
      ingestionAutoDateSubdir: true,
      allowCrossDeviceCopy: false,
      nasBackupDir: '',
      tagstudioCopyPath: '',
      cmadbBaseUrl: 'https://fc2cmadb.com',
      ppvdbBaseUrl: 'https://fc2ppvdb.com',
      avWikiBaseUrl: 'https://av-wiki.net',
      cmadbCookie: '',
      ppvdbCookie: '',
      fc2DefaultTags: '',
      avWikiDefaultTags: '',
      metadataTagBlacklist: '',
      autoDailyBackup: true,
      backupRetentionCount: 14,
      preMigrateRetentionCount: 5,
      probeTimeoutMs: 5000,
    };
    const baseline = readSettingsDraft(base, base);
    const draft = {
      ...baseline,
      uncRoot: '  \\\\NAS\\Media\\  ',
      stagingDir: '  \\\\NAS\\Staging  ',
      nasBackupDir: '  /backup/nas  ',
      tagstudioCopyPath: '  /data/ts_library.sqlite  ',
      backupRetentionCount: '21',
      cmadbCookie: ' session=verify-secret ',
      ingestionTargetSubdir: ' Library/ Month ',
      allowCrossDeviceCopy: true,
      probeTimeoutMs: '5000',
    };
    const touched = new Set<SettingsFieldKey>([
      'uncRoot',
      'stagingDir',
      'nasBackupDir',
      'tagstudioCopyPath',
      'backupRetentionCount',
      'cmadbCookie',
      'ingestionTargetSubdir',
      'allowCrossDeviceCopy',
      'probeTimeoutMs',
    ]);

    const ops = buildSettingsMutationOps(draft, baseline, touched, {});
    assert.deepEqual(ops, [
      { op: 'set', path: ['uncRoot'], value: '//NAS/Media' },
      { op: 'set', path: ['stagingDir'], value: '//NAS/Staging' },
      { op: 'set', path: ['ingestionTargetSubdir'], value: 'Library/ Month' },
      { op: 'set', path: ['allowCrossDeviceCopy'], value: true },
      { op: 'set', path: ['nasBackupDir'], value: '/backup/nas' },
      { op: 'set', path: ['tagstudioCopyPath'], value: '/data/ts_library.sqlite' },
      { op: 'set', path: ['cmadbCookie'], value: ' session=verify-secret ' },
      { op: 'set', path: ['backupRetentionCount'], value: 21 },
    ]);

    const noOpNormalizedOps = buildSettingsMutationOps(
      { ...baseline, ingestionTargetSubdir: ' ingested ' },
      baseline,
      new Set<SettingsFieldKey>(['ingestionTargetSubdir']),
      {},
    );
    assert.deepEqual(noOpNormalizedOps, []);

    const clearSubdirOps = buildSettingsMutationOps(
      { ...baseline, ingestionTargetSubdir: '   ' },
      baseline,
      new Set<SettingsFieldKey>(['ingestionTargetSubdir']),
      {},
    );
    assert.deepEqual(clearSubdirOps, [
      { op: 'set', path: ['ingestionTargetSubdir'], value: '' },
    ]);
  });

  it('emits unset ops for cleared optional fields including avWikiBaseUrl and explicit empty user overrides', () => {
    const value = {
      stagingDir: '/tmp/staging',
      nasBackupDir: '/tmp/nas-backup',
      tagstudioCopyPath: '/tmp/ts.sqlite',
      cmadbCookie: 'cookie=1',
      ppvdbCookie: 'cookie=2',
      avWikiBaseUrl: 'https://mirror.av-wiki.example',
    };
    const baseline = readSettingsDraft(value);
    const draft = {
      ...baseline,
      stagingDir: '   ',
      nasBackupDir: '',
      tagstudioCopyPath: '',
      cmadbCookie: '',
      ppvdbCookie: ' ',
      avWikiBaseUrl: '',
    };
    const touched = new Set<SettingsFieldKey>([
      'stagingDir',
      'nasBackupDir',
      'tagstudioCopyPath',
      'cmadbCookie',
      'ppvdbCookie',
      'avWikiBaseUrl',
    ]);

    const ops = buildSettingsMutationOps(draft, baseline, touched, value);
    assert.deepEqual(ops, [
      { op: 'unset', path: ['stagingDir'] },
      { op: 'unset', path: ['nasBackupDir'] },
      { op: 'unset', path: ['tagstudioCopyPath'] },
      { op: 'unset', path: ['avWikiBaseUrl'] },
      { op: 'unset', path: ['cmadbCookie'] },
      { op: 'unset', path: ['ppvdbCookie'] },
    ]);

    const emptyBaseline = readSettingsDraft({ cmadbCookie: '' });
    const clearOverrideOps = buildSettingsMutationOps(
      emptyBaseline,
      emptyBaseline,
      new Set<SettingsFieldKey>(['cmadbCookie']),
      { cmadbCookie: '' },
    );
    assert.deepEqual(clearOverrideOps, [{ op: 'unset', path: ['cmadbCookie'] }]);

    const tagBaseline = readSettingsDraft({
      fc2DefaultTags: 'FC2',
      avWikiDefaultTags: 'AV-Wiki',
      metadataTagBlacklist: 'Spam',
    });
    const tagSetOps = buildSettingsMutationOps(
      {
        ...tagBaseline,
        fc2DefaultTags: ' FC2 , fc2，Uncensored ',
        avWikiDefaultTags: 'AV-Wiki\nStandard\nav-wiki',
        metadataTagBlacklist: '   , ; ',
      },
      tagBaseline,
      new Set<SettingsFieldKey>(['fc2DefaultTags', 'avWikiDefaultTags', 'metadataTagBlacklist']),
      { fc2DefaultTags: 'FC2', avWikiDefaultTags: 'AV-Wiki', metadataTagBlacklist: 'Spam' },
    );
    assert.deepEqual(tagSetOps, [
      { op: 'set', path: ['fc2DefaultTags'], value: 'FC2, Uncensored' },
      { op: 'set', path: ['avWikiDefaultTags'], value: 'AV-Wiki\nStandard' },
      { op: 'unset', path: ['metadataTagBlacklist'] },
    ]);
  });

  it('validates canonical uncRoot, relative targetSubdir, strict http(s):// URLs, and integer ranges', () => {
    const baseDraft = readSettingsDraft({ uncRoot: '\\\\NAS\\MediaTest' });
    assert.deepEqual(validateSettingsDraft(baseDraft), {});

    assert.equal(validateSettingsDraft({ ...baseDraft, uncRoot: '' }).uncRoot, 'required');
    assert.equal(validateSettingsDraft({ ...baseDraft, uncRoot: '   ' }).uncRoot, 'required');
    assert.equal(validateSettingsDraft({ ...baseDraft, uncRoot: 'Z:\\MediaLibrary' }).uncRoot, 'invalidUncRoot');
    assert.equal(validateSettingsDraft({ ...baseDraft, uncRoot: 'relative/path' }).uncRoot, 'invalidUncRoot');
    assert.deepEqual(validateSettingsDraft({ ...baseDraft, uncRoot: '  \\\\NAS\\Media\\  ' }), {});

    assert.deepEqual(validateSettingsDraft({ ...baseDraft, ingestionTargetSubdir: '' }), {});
    assert.deepEqual(validateSettingsDraft({ ...baseDraft, ingestionTargetSubdir: '   ' }), {});
    assert.deepEqual(validateSettingsDraft({ ...baseDraft, ingestionTargetSubdir: ' Library/ Month ' }), {});
    for (const badSubdir of ['../escape', '/abs', 'Z:\\dir', 'a//b', '.']) {
      assert.equal(
        validateSettingsDraft({ ...baseDraft, ingestionTargetSubdir: badSubdir }).ingestionTargetSubdir,
        'invalidTargetSubdir',
        `Expected invalidTargetSubdir for ${badSubdir}`,
      );
    }

    assert.deepEqual(validateSettingsDraft({ ...baseDraft, avWikiBaseUrl: '' }), {});

    assert.deepEqual(
      validateSettingsDraft({
        ...baseDraft,
        cmadbBaseUrl: 'http://127.0.0.1:8080/api',
        ppvdbBaseUrl: 'https://mirror.example.org',
        avWikiBaseUrl: 'https://av-wiki.example.org/base',
      }),
      {},
    );

    const badUrls = validateSettingsDraft({
      ...baseDraft,
      cmadbBaseUrl: 'ftp://bad.example',
      ppvdbBaseUrl: 'https://user:pass@fc2ppvdb.com',
      avWikiBaseUrl: 'not-a-url',
    });
    assert.equal(badUrls.cmadbBaseUrl, 'invalidUrlProtocol');
    assert.equal(badUrls.ppvdbBaseUrl, 'invalidUrlCredentials');
    assert.equal(badUrls.avWikiBaseUrl, 'invalidUrl');

    const missingSlashesAndBadPort = validateSettingsDraft({
      ...baseDraft,
      cmadbBaseUrl: 'https:metadata.example',
      ppvdbBaseUrl: 'https:/metadata.example',
      avWikiBaseUrl: 'https://metadata.example:65536',
    });
    assert.equal(missingSlashesAndBadPort.cmadbBaseUrl, 'invalidUrlProtocol');
    assert.equal(missingSlashesAndBadPort.ppvdbBaseUrl, 'invalidUrlProtocol');
    assert.equal(missingSlashesAndBadPort.avWikiBaseUrl, 'invalidUrl');

    const emptyRequiredUrl = validateSettingsDraft({
      ...baseDraft,
      cmadbBaseUrl: '',
      ppvdbBaseUrl: 'https://user@fc2ppvdb.com',
    });
    assert.equal(emptyRequiredUrl.cmadbBaseUrl, 'invalidUrl');
    assert.equal(emptyRequiredUrl.ppvdbBaseUrl, 'invalidUrlCredentials');

    const badInts = validateSettingsDraft({
      ...baseDraft,
      backupRetentionCount: '14.5',
      preMigrateRetentionCount: 'abc',
      probeTimeoutMs: '',
    });
    assert.equal(badInts.backupRetentionCount, 'invalidInteger');
    assert.equal(badInts.preMigrateRetentionCount, 'invalidInteger');
    assert.equal(badInts.probeTimeoutMs, 'invalidInteger');

    const outOfRangeLow = validateSettingsDraft({
      ...baseDraft,
      backupRetentionCount: '0',
      preMigrateRetentionCount: '0',
      probeTimeoutMs: '99',
    });
    assert.equal(outOfRangeLow.backupRetentionCount, 'outOfRange');
    assert.equal(outOfRangeLow.preMigrateRetentionCount, 'outOfRange');
    assert.equal(outOfRangeLow.probeTimeoutMs, 'outOfRange');

    const outOfRangeHigh = validateSettingsDraft({
      ...baseDraft,
      backupRetentionCount: '101',
      preMigrateRetentionCount: '51',
      probeTimeoutMs: '100',
    });
    assert.equal(outOfRangeHigh.backupRetentionCount, 'outOfRange');
    assert.equal(outOfRangeHigh.preMigrateRetentionCount, 'outOfRange');
    assert.equal(outOfRangeHigh.probeTimeoutMs, undefined);

    const validMaxTag = 'a'.repeat(200);
    const tooLongTag = 'a'.repeat(201);
    assert.deepEqual(
      validateSettingsDraft({
        ...baseDraft,
        fc2DefaultTags: validMaxTag,
        avWikiDefaultTags: `${validMaxTag}\nShort`,
        metadataTagBlacklist: validMaxTag,
      }),
      {},
    );
    const tagErrors = validateSettingsDraft({
      ...baseDraft,
      fc2DefaultTags: `OK, ${tooLongTag}`,
      metadataTagBlacklist: tooLongTag,
    });
    assert.equal(tagErrors.fc2DefaultTags, 'tagTooLong');
    assert.equal(tagErrors.metadataTagBlacklist, 'tagTooLong');
    assert.equal(tagErrors.avWikiDefaultTags, undefined);
  });
});

describe('Host Volatile Hot-Reload & Cookie Confidentiality (B4 / B5)', () => {
  it('wires all 19 volatile getters through MediaLibraryRemote and hot-reloads without reconstruction', async () => {
    const tempDir = makeTempDir('dsh-settings-remote-');
    try {
      const uncRoot = makeVolatile('\\\\NAS\\MediaA');
      const tagstudioCopyPath = makeVolatile('');
      const probeTimeoutMs = makeVolatile(2500);
      const nasBackupDir = makeVolatile('');
      const backupRetentionCount = makeVolatile(10);
      const preMigrateRetentionCount = makeVolatile(4);
      const autoDailyBackup = makeVolatile(false);
      const stagingDir = makeVolatile('');
      const allowCrossDeviceCopy = makeVolatile(false);
      const ingestionTargetSubdir = makeVolatile('ingested');
      const ingestionAutoDateSubdir = makeVolatile(true);
      const cmadbBaseUrl = makeVolatile('https://cmadb-a.example');
      const ppvdbBaseUrl = makeVolatile('https://ppvdb-a.example');
      const avWikiBaseUrl = makeVolatile('https://avwiki-a.example');
      const cmadbCookie = makeVolatile('a=1');
      const ppvdbCookie = makeVolatile('b=1');
      const fc2DefaultTags = makeVolatile('FC2');
      const avWikiDefaultTags = makeVolatile('');
      const metadataTagBlacklist = makeVolatile('NoiseA');

      const ctx = new Context();
      ctx.provide('typert', {
        register: () => () => {},
      } as never);

      const bundleUrl = new URL('../../bundle/lib/index.js', import.meta.url).href;
      const { MediaLibraryRemote } = (await import(bundleUrl)) as {
        MediaLibraryRemote: typeof MediaLibraryRemoteType;
      };
      const prevDshHome = process.env.DSH_HOME;
      process.env.DSH_HOME = tempDir;
      try {
        const remote = new MediaLibraryRemote(ctx, {
          dataDir: 'media-library',
          uncRoot: uncRoot.ref,
          tagstudioCopyPath: tagstudioCopyPath.ref,
          probeTimeoutMs: probeTimeoutMs.ref,
          nasBackupDir: nasBackupDir.ref,
          backupRetentionCount: backupRetentionCount.ref,
          preMigrateRetentionCount: preMigrateRetentionCount.ref,
          autoDailyBackup: autoDailyBackup.ref,
          stagingDir: stagingDir.ref,
          allowCrossDeviceCopy: allowCrossDeviceCopy.ref,
          ingestionTargetSubdir: ingestionTargetSubdir.ref,
          ingestionAutoDateSubdir: ingestionAutoDateSubdir.ref,
          cmadbBaseUrl: cmadbBaseUrl.ref,
          ppvdbBaseUrl: ppvdbBaseUrl.ref,
          avWikiBaseUrl: avWikiBaseUrl.ref,
          cmadbCookie: cmadbCookie.ref,
          ppvdbCookie: ppvdbCookie.ref,
          fc2DefaultTags: fc2DefaultTags.ref,
          avWikiDefaultTags: avWikiDefaultTags.ref,
          metadataTagBlacklist: metadataTagBlacklist.ref,
        });

        assert.deepEqual(remote.spikeService.config.getMetadataTagRules().defaultTagsBySite.fc2, ['FC2']);
        assert.equal(remote.spikeService.config.getMetadataTagRules().blacklistNormalized.has('noisea'), true);

        fc2DefaultTags.set('FC2, Uncensored');
        avWikiDefaultTags.set('AV-Wiki');
        metadataTagBlacklist.set('NoiseB');
        assert.deepEqual(remote.spikeService.config.getMetadataTagRules().defaultTagsBySite.fc2, ['FC2', 'Uncensored']);
        assert.deepEqual(remote.spikeService.config.getMetadataTagRules().defaultTagsBySite.avwiki, ['AV-Wiki']);
        assert.equal(remote.spikeService.config.getMetadataTagRules().blacklistNormalized.has('noiseb'), true);
        assert.equal(remote.spikeService.config.getMetadataTagRules().blacklistNormalized.has('noisea'), false);

        const ops1 = await remote.getOpsStatus();
        assert.equal(ops1.dailyRetentionCount, 10);
        assert.equal(ops1.preMigrateRetentionCount, 4);
        assert.equal(ops1.autoDailyBackup, false);
        assert.equal(ops1.nasBackupDir, null);

        backupRetentionCount.set(22);
        preMigrateRetentionCount.set(7);
        autoDailyBackup.set(true);
        nasBackupDir.set(path.join(tempDir, 'nas-archive'));
        uncRoot.set('\\\\NAS\\MediaB');
        ingestionTargetSubdir.set('sorted');
        ingestionAutoDateSubdir.set(false);

        const ops2 = await remote.getOpsStatus();
        assert.equal(ops2.dailyRetentionCount, 22);
        assert.equal(ops2.preMigrateRetentionCount, 7);
        assert.equal(ops2.autoDailyBackup, true);
        assert.equal(ops2.nasBackupDir, path.join(tempDir, 'nas-archive'));

        const status = await remote.spikeStatus();
        assert.equal(status.activeUncRoot, '//NAS/MediaB');
        assert.equal(status.ingestionTargetSubdir, 'sorted');
        assert.equal(status.ingestionAutoDateSubdir, false);
      } finally {
        await ctx.fiber.dispose();
        if (prevDshHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = prevDshHome;
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('hot-reloads backup retention, autoDailyBackup, probeTimeoutMs, allowCrossDeviceCopy, and metadata URLs/cookies on a single service instance', async () => {
    const tempDir = makeTempDir('dsh-settings-hotreload-');
    const stagingPath = path.join(tempDir, 'staging');
    const targetRoot = path.join(tempDir, 'nas-root');
    fs.mkdirSync(stagingPath, { recursive: true });
    fs.mkdirSync(targetRoot, { recursive: true });

    let currentDailyRetention = 5;
    let currentPreMigrateRetention = 3;
    let currentAutoDailyBackup = false;
    let currentProbeTimeout = 1800;
    let currentAllowExdev = false;
    let currentCmadbUrl = 'https://cmadb-v1.example';
    let currentPpvdbUrl = 'https://ppvdb-v1.example';
    let currentAvWikiUrl = 'https://avwiki-v1.example';
    let currentCmadbCookie = 'cmadb_secret=ALPHA_TOKEN_987';
    let currentPpvdbCookie = 'ppvdb_secret=BETA_TOKEN_654';
    let nowMs = Date.parse('2026-05-01T10:00:00.000Z');

    const uncRoot = '//NAS/HotReloadShare';
    const mapPath = (p: string): string => {
      if (p.startsWith(uncRoot)) {
        const rel = p.slice(uncRoot.length).replace(/^\/+/, '');
        return rel ? path.join(targetRoot, rel) : targetRoot;
      }
      return p;
    };
    const observedProbeTimeouts: number[] = [];
    const exdevFileOps: IngestionFileOps = {
      exists: (p) => defaultIngestionFileOps.exists(mapPath(p)),
      statSize: (p) => defaultIngestionFileOps.statSize(mapPath(p)),
      sha256: (p) => defaultIngestionFileOps.sha256(mapPath(p)),
      readRange: (p, offset, length) => defaultIngestionFileOps.readRange(mapPath(p), offset, length),
      ensureDir: (d) => defaultIngestionFileOps.ensureDir(mapPath(d)),
      async rename() {
        const err = new Error('Simulated EXDEV') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      },
      copyFile: (src, dest) => defaultIngestionFileOps.copyFile(mapPath(src), mapPath(dest)),
      removeFile: (p) => defaultIngestionFileOps.removeFile(mapPath(p)),
    };

    const service = new MediaLibrarySpikeService({
      baseDir: tempDir,
      configuredStagingDir: () => stagingPath,
      configuredTargetSubdir: () => 'ingested',
      configuredAutoDateSubdir: () => false,
      allowCrossDeviceCopy: () => currentAllowExdev,
      backupRetentionCount: () => currentDailyRetention,
      preMigrateRetentionCount: () => currentPreMigrateRetention,
      autoDailyBackup: () => currentAutoDailyBackup,
      probeTimeoutMs: () => currentProbeTimeout,
      cmadbBaseUrl: () => currentCmadbUrl,
      ppvdbBaseUrl: () => currentPpvdbUrl,
      configuredAvWikiBaseUrl: () => currentAvWikiUrl,
      configuredCmadbCookie: () => currentCmadbCookie,
      configuredPpvdbCookie: () => currentPpvdbCookie,
      ingestionFileOps: exdevFileOps,
      now: () => new Date(nowMs),
      roots: [
        {
          rootId: 'nas-main',
          label: 'Test Root',
          canonicalUncRoot: uncRoot,
          enabled: true,
        },
      ],
      fileProbe: async (_target, timeoutMs): Promise<FileProbeResult> => {
        observedProbeTimeouts.push(timeoutMs);
        return { ok: false, code: 'FILE_NOT_FOUND', message: 'stubbed probe' };
      },
    });

    try {
      const tag1 = await service.createTag({ name: 'TagOne' });
      assert.equal(tag1.ok, true);
      assert.equal((await service.getOpsStatus()).backups.length, 0);

      currentAutoDailyBackup = true;
      nowMs += 60_000;
      const tag2 = await service.createTag({ name: 'TagTwo' });
      assert.equal(tag2.ok, true);
      assert.equal((await service.getOpsStatus()).backups.length, 1);

      currentAutoDailyBackup = false;
      nowMs += 1000;
      await service.createBackup({ reason: 'manual' });
      nowMs += 1000;
      await service.createBackup({ reason: 'manual' });
      assert.equal((await service.getOpsStatus()).backups.length, 3);

      currentDailyRetention = 1.9;
      nowMs += 1000;
      const prunedBackup = await service.createBackup({ reason: 'manual' });
      assert.equal(prunedBackup.ok, true);
      assert.equal((await service.getOpsStatus()).dailyRetentionCount, 1);
      assert.equal((await service.getOpsStatus()).backups.length, 1);

      const videoName = 'FC2-PPV-1234567.mp4';
      fs.writeFileSync(path.join(stagingPath, videoName), 'sample-video-bytes');
      await service.openStagingFile({ relativePath: videoName });
      currentProbeTimeout = 7777.8;
      await service.openStagingFile({ relativePath: videoName });
      currentProbeTimeout = 10;
      await service.openStagingFile({ relativePath: videoName });
      assert.deepEqual(observedProbeTimeouts, [1800, 7777, 100]);

      const avWikiVideo = 'ABP-123.mp4';
      fs.writeFileSync(path.join(stagingPath, avWikiVideo), 'avwiki-video-bytes');
      const scanRes = await service.scanStagingFiles();
      assert.equal(scanRes.ok, true);
      assert.equal(scanRes.files.some((f) => f.filename === videoName), true);
      assert.equal(scanRes.files.some((f) => f.filename === avWikiVideo), true);

      const seenRequests: Array<{ url: string; cookie: string | undefined }> = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        seenRequests.push({ url, cookie: headers.Cookie });
        if (url.includes('cmadb')) {
          return { status: 404, ok: false, text: async () => 'Not Found' } as Response;
        }
        return {
          status: 200,
          ok: true,
          text: async () => '<html><head><title>Sample Title</title></head><body><h1>Sample Title</h1></body></html>',
        } as Response;
      }) as typeof fetch;

      let fc2ManifestId = 0;
      try {
        const fc2FirstRes = await service.fetchIngestionMetadata({ relativePath: videoName });
        assert.ok(fc2FirstRes.manifest, 'Expected FC2 manifest to be created on fetch');
        fc2ManifestId = fc2FirstRes.manifest.id;
        const fc2First = seenRequests.slice();
        assert.ok(fc2First.some((r) => r.url.startsWith('https://cmadb-v1.example') && r.cookie === 'cmadb_secret=ALPHA_TOKEN_987'));
        assert.ok(fc2First.some((r) => r.url.startsWith('https://ppvdb-v1.example') && r.cookie === 'ppvdb_secret=BETA_TOKEN_654'));

        seenRequests.length = 0;
        currentCmadbUrl = 'https://cmadb-v2.example';
        currentPpvdbUrl = 'https://ppvdb-v2.example';
        currentCmadbCookie = 'cmadb_secret=UPDATED_ALPHA';
        currentPpvdbCookie = 'ppvdb_secret=UPDATED_BETA';

        await service.fetchIngestionMetadata({ manifestId: fc2ManifestId });
        assert.ok(seenRequests.some((r) => r.url.startsWith('https://cmadb-v2.example') && r.cookie === 'cmadb_secret=UPDATED_ALPHA'));
        assert.ok(seenRequests.some((r) => r.url.startsWith('https://ppvdb-v2.example') && r.cookie === 'ppvdb_secret=UPDATED_BETA'));

        seenRequests.length = 0;
        const avFirstRes = await service.fetchIngestionMetadata({ relativePath: avWikiVideo });
        assert.ok(avFirstRes.manifest, 'Expected AV-Wiki manifest to be created on fetch');
        assert.ok(seenRequests.some((r) => r.url.startsWith('https://avwiki-v1.example')));

        seenRequests.length = 0;
        currentAvWikiUrl = '';
        await service.fetchIngestionMetadata({ manifestId: avFirstRes.manifest.id });
        assert.ok(seenRequests.some((r) => r.url.startsWith('https://av-wiki.net')));
      } finally {
        globalThis.fetch = originalFetch;
      }

      const reviewRes = await service.reviewIngestion({
        manifestId: fc2ManifestId,
        decision: 'approved',
        title: 'Test Video',
        newTagNames: ['TagOne'],
      });
      assert.equal(reviewRes.ok, true);

      const commitBlocked = await service.commitIngestion({ manifestId: fc2ManifestId });
      assert.equal(commitBlocked.ok, false);
      assert.equal(commitBlocked.code, 'MOVE_FAILED');
      assert.match(commitBlocked.message, /Cross-device copy is disabled/i);

      await service.reviewIngestion({
        manifestId: fc2ManifestId,
        decision: 'approved',
        title: 'Test Video',
        newTagNames: ['TagOne'],
      });
      currentAllowExdev = true;
      const commitAllowed = await service.commitIngestion({ manifestId: fc2ManifestId });
      assert.equal(commitAllowed.ok, true, `Expected EXDEV copy fallback to succeed: ${commitAllowed.message}`);

      const jsonReport = await service.exportMappingReport({ format: 'json' });
      const csvReport = await service.exportMappingReport({ format: 'csv' });
      assert.equal(jsonReport.ok, true);
      assert.equal(csvReport.ok, true);

      const dbPath = path.join(tempDir, 'media-library', 'library.sqlite3');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      let mutationLogDump = '';
      try {
        const rows = db.prepare('SELECT * FROM mutation_log').all();
        assert.ok(rows.length > 0, 'Expected mutation_log to contain recorded mutations');
        mutationLogDump = JSON.stringify(rows);
      } finally {
        db.close();
      }

      const secrets = [
        'ALPHA_TOKEN_987',
        'BETA_TOKEN_654',
        'UPDATED_ALPHA',
        'UPDATED_BETA',
        'cmadb_secret',
        'ppvdb_secret',
      ];
      for (const secret of secrets) {
        assert.equal(mutationLogDump.includes(secret), false, `Cookie leaked into mutation_log: ${secret}`);
        assert.equal(jsonReport.content.includes(secret), false, `Cookie leaked into JSON export: ${secret}`);
        assert.equal(csvReport.content.includes(secret), false, `Cookie leaked into CSV export: ${secret}`);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
