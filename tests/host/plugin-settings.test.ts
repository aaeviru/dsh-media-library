import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Config } from '../../src/config.ts';
import { MediaLibrarySpikeService } from '../../src/spike-service.ts';
import {
  buildSettingsMutationOps,
  isSettingsDraftDirty,
  readSettingsDraft,
  validateSettingsDraft,
} from '../../src/client/ui/settings-form-model.ts';
import { defaultIngestionFileOps, type IngestionFileOps } from '../../src/ingestion/index.ts';

const UNC_ROOT = '\\\\NAS\\MediaShare';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Issue #70: Plugin settings schema, form model, hot-reload, and cookie isolation', () => {
  it('B2: Config schema marks all 16 editable fields volatile, keeps dataDir non-volatile, and validates bounds/URLs', () => {
    const dict = (Config as unknown as { dict: Record<string, { meta?: { volatile?: unknown } }> }).dict;
    const volatileFields = [
      'uncRoot',
      'tagstudioCopyPath',
      'probeTimeoutMs',
      'nasBackupDir',
      'backupRetentionCount',
      'preMigrateRetentionCount',
      'autoDailyBackup',
      'stagingDir',
      'allowCrossDeviceCopy',
      'ingestionTargetSubdir',
      'ingestionAutoDateSubdir',
      'cmadbBaseUrl',
      'ppvdbBaseUrl',
      'avWikiBaseUrl',
      'cmadbCookie',
      'ppvdbCookie',
    ];

    for (const field of volatileFields) {
      assert.ok(dict[field]?.meta?.volatile, `Expected ${field} to be volatile`);
    }
    assert.ok(!dict.dataDir?.meta?.volatile, 'dataDir must stay non-volatile');

    // Optional clearable string fields have undefined default so DSH unset removes the key.
    for (const optionalField of ['stagingDir', 'nasBackupDir', 'tagstudioCopyPath', 'cmadbCookie', 'ppvdbCookie']) {
      const resolved = Config({});
      const val = (resolved as unknown as Record<string, { get(): unknown }>)[optionalField]?.get();
      assert.equal(val, undefined, `Expected ${optionalField} default to be undefined`);
    }

    // Existing bounds still apply
    assert.throws(() => Config({ probeTimeoutMs: 50 }), 'probeTimeoutMs < 100 must be rejected');
    assert.throws(() => Config({ backupRetentionCount: 0 }), 'backupRetentionCount < 1 must be rejected');
    assert.throws(() => Config({ backupRetentionCount: 101 }), 'backupRetentionCount > 100 must be rejected');
    assert.throws(() => Config({ preMigrateRetentionCount: 0 }), 'preMigrateRetentionCount < 1 must be rejected');
    assert.throws(() => Config({ preMigrateRetentionCount: 51 }), 'preMigrateRetentionCount > 50 must be rejected');

    // Backward compatibility: profiles valid before #70 stay valid
    const legacy = Config({
      uncRoot: '\\\\SynologyNAS\\Media',
      probeTimeoutMs: 180000,
      avWikiBaseUrl: '',
    });
    const live = legacy as unknown as Record<string, { get(): unknown }>;
    assert.equal(live.uncRoot?.get(), '\\\\SynologyNAS\\Media');
    assert.equal(live.probeTimeoutMs?.get(), 180000);
    assert.equal(live.avWikiBaseUrl?.get(), '');
  });

  it('B3 & B5: settings-form-model excludes dataDir, validates fields, preserves raw paths, and emits minimal set/unset ops', () => {
    const baseline = readSettingsDraft({
      dataDir: 'custom-local-dir',
      uncRoot: '\\\\NAS\\Media',
      stagingDir: '\\\\NAS\\Media\\temp',
      ingestionTargetSubdir: 'ingested',
      ingestionAutoDateSubdir: true,
      allowCrossDeviceCopy: false,
      tagstudioCopyPath: 'C:\\ts\\ts_library.sqlite',
      nasBackupDir: '\\\\NAS\\Backups',
      autoDailyBackup: true,
      backupRetentionCount: 14,
      preMigrateRetentionCount: 5,
      probeTimeoutMs: 5000,
      cmadbBaseUrl: 'https://fc2cmadb.com',
      ppvdbBaseUrl: 'https://fc2ppvdb.com',
      avWikiBaseUrl: 'https://av-wiki.net',
      cmadbCookie: 'sid=abc',
      ppvdbCookie: '',
    });

    assert.equal('dataDir' in baseline, false, 'dataDir must never enter SettingsDraft');
    assert.equal(isSettingsDraftDirty(baseline, { ...baseline }), false);
    assert.deepEqual(buildSettingsMutationOps(baseline, { ...baseline }), []);

    // Validation catches blank uncRoot, invalid URLs, and out-of-range / non-int numbers
    const invalidDraft = {
      ...baseline,
      uncRoot: '   ',
      cmadbBaseUrl: 'javascript:alert(1)',
      ppvdbBaseUrl: 'https://user:pass@fc2ppvdb.com',
      avWikiBaseUrl: 'ftp://av-wiki.net',
      backupRetentionCount: '101',
      preMigrateRetentionCount: '0',
      probeTimeoutMs: '50.5',
    };
    const errors = validateSettingsDraft(invalidDraft);
    assert.equal(errors.uncRoot?.code, 'required');
    assert.equal(errors.cmadbBaseUrl?.code, 'invalidUrl');
    assert.equal(errors.ppvdbBaseUrl?.code, 'invalidUrl');
    assert.equal(errors.avWikiBaseUrl?.code, 'invalidUrl');
    assert.equal(errors.backupRetentionCount?.code, 'invalidIntRange');
    assert.equal(errors.preMigrateRetentionCount?.code, 'invalidIntRange');
    assert.equal(errors.probeTimeoutMs?.code, 'invalidIntRange');
    assert.equal(isSettingsDraftDirty(baseline, invalidDraft), true);

    // Validation rejects invalid ports and allows legacy empty avWikiBaseUrl without blocking unrelated edits
    assert.equal(
      validateSettingsDraft({ ...baseline, cmadbBaseUrl: 'https://example.com:99999' }).cmadbBaseUrl?.code,
      'invalidUrl',
    );
    const legacyEmptyAvWiki = readSettingsDraft({
      uncRoot: '\\\\NAS\\Media',
      avWikiBaseUrl: '',
      backupRetentionCount: 14,
    });
    const editedRetention = { ...legacyEmptyAvWiki, backupRetentionCount: '21' };
    assert.deepEqual(validateSettingsDraft(editedRetention), {});
    assert.deepEqual(buildSettingsMutationOps(legacyEmptyAvWiki, editedRetention), [
      { op: 'set', path: ['backupRetentionCount'], value: 21 },
    ]);

    // Incremental diff: raw path preserved, optional strings emit unset, ingestionTargetSubdir emits set ""
    const nextDraft = {
      ...baseline,
      uncRoot: '\\\\NAS\\Media Library ',
      stagingDir: '   ',
      nasBackupDir: '',
      cmadbCookie: '',
      ingestionTargetSubdir: '  ',
      backupRetentionCount: '21',
      autoDailyBackup: false,
      cmadbBaseUrl: ' https://custom.cmadb.test ',
    };
    assert.deepEqual(validateSettingsDraft(nextDraft), {});
    const ops = buildSettingsMutationOps(baseline, nextDraft);
    assert.deepEqual(ops, [
      { op: 'set', path: ['uncRoot'], value: '\\\\NAS\\Media Library ' },
      { op: 'unset', path: ['stagingDir'] },
      { op: 'unset', path: ['nasBackupDir'] },
      { op: 'unset', path: ['cmadbCookie'] },
      { op: 'set', path: ['ingestionTargetSubdir'], value: '' },
      { op: 'set', path: ['autoDailyBackup'], value: false },
      { op: 'set', path: ['backupRetentionCount'], value: 21 },
      { op: 'set', path: ['cmadbBaseUrl'], value: 'https://custom.cmadb.test' },
    ]);
  });

  it('B4: newly-volatile settings hot-reload without recreating MediaLibrarySpikeService', async () => {
    const tmp = makeTempDir('dsh-settings-hotreload-');
    const stagingDir = path.join(tmp, 'staging');
    const targetRoot = path.join(tmp, 'nas-root');
    const mapUnc = (p: string) =>
      p.startsWith(UNC_ROOT) ? path.join(targetRoot, p.slice(UNC_ROOT.length).replaceAll('\\', '/')) : p;
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.mkdirSync(targetRoot, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'FC2-PPV-1476760.mp4'), 'video-payload');

    let backupRetentionCount = 14;
    let preMigrateRetentionCount = 5;
    let autoDailyBackup = false;
    let probeTimeoutMs = 2500;
    let allowCrossDeviceCopy = false;
    let cmadbBaseUrl = 'https://cmadb-v1.test';
    let ppvdbBaseUrl = 'https://ppvdb-v1.test';
    let cmadbCookie = 'cookie-v1';
    let nasBackupDir = '';

    const probeTimeouts: number[] = [];
    const fetchCalls: Array<{ url: string; cookie: string | null }> = [];
    const originalFetch = globalThis.fetch;

    const exdevFileOps: IngestionFileOps = {
      exists: (p) => defaultIngestionFileOps.exists(mapUnc(p)),
      statSize: (p) => defaultIngestionFileOps.statSize(mapUnc(p)),
      sha256: (p) => defaultIngestionFileOps.sha256(mapUnc(p)),
      readRange: (p, off, len) => defaultIngestionFileOps.readRange(mapUnc(p), off, len),
      ensureDir: (p) => defaultIngestionFileOps.ensureDir(mapUnc(p)),
      rename: async () => {
        const err = new Error('EXDEV: cross-device link not permitted') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      },
      copyFile: (a, b) => defaultIngestionFileOps.copyFile(mapUnc(a), mapUnc(b)),
      removeFile: (p) => defaultIngestionFileOps.removeFile(mapUnc(p)),
    };

    const service = new MediaLibrarySpikeService({
      baseDir: tmp,
      configuredUncRoot: () => UNC_ROOT,
      configuredStagingDir: () => stagingDir,
      configuredNasBackupDir: () => nasBackupDir,
      backupRetentionCount: () => backupRetentionCount,
      preMigrateRetentionCount: () => preMigrateRetentionCount,
      autoDailyBackup: () => autoDailyBackup,
      probeTimeoutMs: () => probeTimeoutMs,
      allowCrossDeviceCopy: () => allowCrossDeviceCopy,
      cmadbBaseUrl: () => cmadbBaseUrl,
      ppvdbBaseUrl: () => ppvdbBaseUrl,
      configuredCmadbCookie: () => cmadbCookie,
      ingestionFileOps: exdevFileOps,
      fileProbe: async (_p, timeoutMs) => {
        probeTimeouts.push(timeoutMs);
        return { ok: true };
      },
      opener: {
        openPath: async () => {},
        revealPath: async () => {},
      },
      roots: [{ rootId: 'nas-main', label: 'NAS', canonicalUncRoot: UNC_ROOT, enabled: true }],
    });

    try {
      // 1. Ops status reflects live getter changes
      const ops1 = await service.getOpsStatus();
      assert.equal(ops1.dailyRetentionCount, 14);
      assert.equal(ops1.preMigrateRetentionCount, 5);
      assert.equal(ops1.autoDailyBackup, false);
      assert.equal(ops1.nasBackupDir, null);

      backupRetentionCount = 21;
      preMigrateRetentionCount = 9;
      autoDailyBackup = true;
      nasBackupDir = path.join(tmp, 'cold-backup');

      const ops2 = await service.getOpsStatus();
      assert.equal(ops2.dailyRetentionCount, 21);
      assert.equal(ops2.preMigrateRetentionCount, 9);
      assert.equal(ops2.autoDailyBackup, true);
      assert.equal(ops2.nasBackupDir, nasBackupDir);

      // 2. probeTimeoutMs hot-reloads in openStagingFile
      await service.openStagingFile({ relativePath: 'FC2-PPV-1476760.mp4' });
      probeTimeoutMs = 9100;
      await service.openStagingFile({ relativePath: 'FC2-PPV-1476760.mp4' });
      assert.deepEqual(probeTimeouts, [2500, 9100]);

      // 3. cmadbBaseUrl + cmadbCookie hot-reload in fetchIngestionMetadata
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        fetchCalls.push({ url, cookie: headers.get('cookie') });
        return new Response('<html><title>FC2-PPV-1476760 Sample</title></html>', { status: 200 });
      }) as typeof globalThis.fetch;

      const scan = await service.scanStagingFiles();
      assert.equal(scan.ok, true, JSON.stringify(scan.error));
      const relativePath = 'FC2-PPV-1476760.mp4';

      await service.fetchIngestionMetadata({ relativePath });
      cmadbBaseUrl = 'https://cmadb-v2.test';
      cmadbCookie = 'cookie-v2';
      await service.fetchIngestionMetadata({ relativePath });

      assert.ok(fetchCalls.some((c) => c.url.startsWith('https://cmadb-v1.test') && c.cookie === 'cookie-v1'));
      assert.ok(fetchCalls.some((c) => c.url.startsWith('https://cmadb-v2.test') && c.cookie === 'cookie-v2'));

      // 4. allowCrossDeviceCopy hot-reloads in commitIngestion
      const review = await service.reviewIngestion({
        relativePath,
        decision: 'approved',
        title: 'Sample Title',
        catalogNumber: 'FC2-1476760',
        mediaDate: '2026-03-15',
      });
      assert.equal(review.ok, true, JSON.stringify(review));
      const manifestId = review.manifest?.id;
      assert.ok(typeof manifestId === 'number');

      const commitDenied = await service.commitIngestion({ manifestId });
      assert.equal(commitDenied.ok, false);

      allowCrossDeviceCopy = true;
      const commitAllowed = await service.commitIngestion({ manifestId });
      assert.equal(commitAllowed.ok, true);
    } finally {
      globalThis.fetch = originalFetch;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('B5: Cookie values never appear in mutation_log or exportMappingReport outputs', async () => {
    const tmp = makeTempDir('dsh-settings-cookie-leak-');
    const secretCmadb = 'cmadb_super_secret_token_70';
    const secretPpvdb = 'ppvdb_super_secret_token_70';

    const service = new MediaLibrarySpikeService({
      baseDir: tmp,
      autoDailyBackup: false,
      configuredCmadbCookie: () => secretCmadb,
      configuredPpvdbCookie: () => secretPpvdb,
    });

    try {
      const created = await service.createTag({ name: 'SafeTag' });
      assert.equal(created.ok, true);

      const jsonReport = await service.exportMappingReport({ format: 'json' });
      assert.equal(jsonReport.ok, true);
      assert.equal(jsonReport.content.includes(secretCmadb), false);
      assert.equal(jsonReport.content.includes(secretPpvdb), false);

      const csvReport = await service.exportMappingReport({ format: 'csv' });
      assert.equal(csvReport.ok, true);
      assert.equal(csvReport.content.includes(secretCmadb), false);
      assert.equal(csvReport.content.includes(secretPpvdb), false);

      const db = new DatabaseSync(path.join(tmp, 'media-library', 'library.sqlite3'));
      try {
        const rows = db.prepare('SELECT payload_json FROM mutation_log').all() as Array<{ payload_json: string }>;
        for (const row of rows) {
          assert.equal(row.payload_json.includes(secretCmadb), false);
          assert.equal(row.payload_json.includes(secretPpvdb), false);
        }
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
