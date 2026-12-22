import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  joinContainedPath,
  joinRelativePath,
  normalizeAbsolutePath,
  normalizeRelativePath,
  normalizeUncRoot,
} from '../../src/domain/paths.ts';
import {
  DEFAULT_M1_ROOT_ID,
  MediaLibrarySpikeService,
  classifyFsError,
  defaultUncFileProbe,
} from '../../src/spike-service.ts';
import type { MediaRootConfig } from '../../src/types.ts';

describe('Kind-Specific Pure Path Normalization & Containment (Issue #84 / #143)', () => {
  it('normalizes UNC roots (including extended \\\\?\\UNC\\), Windows drives, POSIX absolute, and relative paths to /', () => {
    // UNC roots & subpaths
    assert.deepEqual(normalizeUncRoot('\\\\SynologyNAS\\MediaLibrary\\'), {
      ok: true,
      path: '//SynologyNAS/MediaLibrary',
    });
    assert.deepEqual(normalizeUncRoot('\\\\192.168.50.10\\video\\sub_library'), {
      ok: true,
      path: '//192.168.50.10/video/sub_library',
    });
    assert.deepEqual(normalizeUncRoot('\\\\?\\UNC\\SynologyNAS\\MediaLibrary'), {
      ok: true,
      path: '//SynologyNAS/MediaLibrary',
    });
    assert.deepEqual(normalizeUncRoot('//?/unc/SynologyNAS/MediaLibrary/'), {
      ok: true,
      path: '//SynologyNAS/MediaLibrary',
    });

    // Windows drive roots & subpaths (preserves original case)
    assert.deepEqual(normalizeAbsolutePath('C:\\'), { ok: true, path: 'C:/' });
    assert.deepEqual(normalizeAbsolutePath('c:\\Media\\Sub\\'), { ok: true, path: 'c:/Media/Sub' });
    assert.deepEqual(joinContainedPath('D:/Data/', '2026\\clip.mp4'), {
      ok: true,
      path: 'D:/Data/2026/clip.mp4',
    });
    assert.deepEqual(joinContainedPath('C:/', 'clip.mp4'), { ok: true, path: 'C:/clip.mp4' });

    // POSIX absolute roots & subpaths
    assert.deepEqual(normalizeAbsolutePath('/'), { ok: true, path: '/' });
    assert.deepEqual(normalizeAbsolutePath('/tmp/staging/'), { ok: true, path: '/tmp/staging' });
    assert.deepEqual(joinContainedPath('/tmp/staging/', 'sub\\clip.mp4'), {
      ok: true,
      path: '/tmp/staging/sub/clip.mp4',
    });
    assert.deepEqual(joinContainedPath('/', 'tmp', 'clip.mp4'), { ok: true, path: '/tmp/clip.mp4' });

    // Relative paths & empty first part (optional subdir)
    assert.deepEqual(normalizeRelativePath('', { allowEmpty: true }), { ok: true, path: '' });
    assert.deepEqual(joinRelativePath('', '2026/12', 'clip.mp4'), {
      ok: true,
      path: '2026/12/clip.mp4',
    });
    assert.deepEqual(normalizeRelativePath('ingested\\2026'), { ok: true, path: 'ingested/2026' });
  });

  it('joins UNC roots and relative paths with strict containment and preserves original case & raw spaces', () => {
    const joined = joinContainedPath(
      '\\\\SynologyNAS\\MediaLibrary',
      '2026\\动画归档\\part 1, scene 2 [1080p].mkv',
    );
    assert.deepEqual(joined, {
      ok: true,
      path: '//SynologyNAS/MediaLibrary/2026/动画归档/part 1, scene 2 [1080p].mkv',
    });

    const plain = joinContainedPath('//SynologyNAS/MediaLibrary', 'clip.mp4');
    const leadingSpace = joinContainedPath('//SynologyNAS/MediaLibrary', ' clip.mp4');
    const nestedSpaces = joinContainedPath('//SynologyNAS/MediaLibrary', ' folder\\ clip.mp4 ');
    assert.deepEqual(plain, { ok: true, path: '//SynologyNAS/MediaLibrary/clip.mp4' });
    assert.deepEqual(leadingSpace, { ok: true, path: '//SynologyNAS/MediaLibrary/ clip.mp4' });
    assert.deepEqual(nestedSpaces, { ok: true, path: '//SynologyNAS/MediaLibrary/ folder/ clip.mp4 ' });
    assert.notEqual(leadingSpace.ok && leadingSpace.path, plain.ok && plain.path);
  });

  it('rejects 0 args, non-strings, NUL bytes, malformed UNC/empty/whitespace segments, drive-relative, and traversal', () => {
    assert.equal(joinRelativePath().ok, false);
    assert.equal(joinContainedPath('//SynologyNAS/Media').ok, false);
    assert.equal(normalizeAbsolutePath(null as unknown as string).ok, false);
    assert.equal(joinRelativePath('a', 123 as unknown as string).ok, false);

    const invalidAbsoluteCases: readonly string[] = [
      '',
      '   ',
      'relative/path',
      '//',
      '//SynologyNAS',
      '//SynologyNAS/',
      '///SynologyNAS/Share',
      '//?/UNC',
      '//?/UNC/',
      '//?/UNC/OnlyServer',
      '//?/UNC//Server/Share',
      '//?/C:/Media',
      '\\\\?\\C:\\Media',
      '//./PhysicalDrive0',
      '//SynologyNAS/C:/Media',
      '//SynologyNAS//Media',
      '//SynologyNAS/Media//',
      '//SynologyNAS/   /Media',
      'C://a',
      'C:/a//b',
      '/a//b',
      '//SynologyNAS/Media\0Library',
    ];
    for (const raw of invalidAbsoluteCases) {
      const res = normalizeAbsolutePath(raw);
      assert.equal(res.ok, false, `Expected INVALID_PATH for absolute: ${JSON.stringify(raw)}`);
      if (!res.ok) assert.equal(res.code, 'INVALID_PATH', `Expected INVALID_PATH for absolute: ${JSON.stringify(raw)}`);
    }

    const invalidRelativeCases: readonly string[] = [
      '',
      '   ',
      'a//b',
      'a/',
      'a/   /b',
    ];
    for (const raw of invalidRelativeCases) {
      const res = normalizeRelativePath(raw);
      assert.equal(res.ok, false, `Expected INVALID_PATH for relative: ${JSON.stringify(raw)}`);
      if (!res.ok) assert.equal(res.code, 'INVALID_PATH', `Expected INVALID_PATH for relative: ${JSON.stringify(raw)}`);
    }

    const invalidJoinCases: ReadonlyArray<readonly [string, ...string[]]> = [
      ['//SynologyNAS/Media', ''],
      ['//SynologyNAS/Media', '   '],
      ['//SynologyNAS/Media', 'movies\\bad\0file.mkv'],
      ['//SynologyNAS/Media', 'movies\\\\double-slash.mkv'],
      ['//SynologyNAS/Media', 'movies/'],
    ];
    for (const [base, ...parts] of invalidJoinCases) {
      const res = joinContainedPath(base, ...parts);
      assert.equal(res.ok, false, `Expected INVALID_PATH for join: ${JSON.stringify([base, ...parts])}`);
      if (!res.ok) assert.equal(res.code, 'INVALID_PATH', `Expected INVALID_PATH for join: ${JSON.stringify([base, ...parts])}`);
    }
    assert.equal(joinRelativePath('', '').ok, false);
    assert.equal(joinRelativePath('ingested', '', 'clip.mp4').ok, false);

    const traversalAbsoluteCases: readonly string[] = [
      'C:',
      'C:foo',
      '//SynologyNAS/../OtherShare',
      '//SynologyNAS/./Media',
      'C:/../escape',
      '/tmp/../etc',
    ];
    for (const raw of traversalAbsoluteCases) {
      const res = normalizeAbsolutePath(raw);
      assert.equal(res.ok, false, `Expected PATH_TRAVERSAL_REJECTED for: ${JSON.stringify(raw)}`);
      if (!res.ok) assert.equal(res.code, 'PATH_TRAVERSAL_REJECTED', `Expected PATH_TRAVERSAL_REJECTED for: ${JSON.stringify(raw)}`);
    }

    const traversalRelativeCases: readonly string[] = [
      '.',
      '..',
      'a/../b',
      '/etc/passwd',
      'C:/Windows/System32',
      '\\\\EvilServer\\Share\\a.mkv',
    ];
    for (const raw of traversalRelativeCases) {
      const res = normalizeRelativePath(raw);
      assert.equal(res.ok, false, `Expected PATH_TRAVERSAL_REJECTED for relative: ${JSON.stringify(raw)}`);
      if (!res.ok) assert.equal(res.code, 'PATH_TRAVERSAL_REJECTED', `Expected PATH_TRAVERSAL_REJECTED for relative: ${JSON.stringify(raw)}`);
    }

    const traversalJoinCases: ReadonlyArray<readonly [string, ...string[]]> = [
      ['//SynologyNAS/Media', '..\\secret.mkv'],
      ['//SynologyNAS/Media', 'movies\\..\\..\\OtherShare\\secret.mkv'],
      ['//SynologyNAS/Media', '.\\movies\\a.mkv'],
      ['//SynologyNAS/Media', '\\movies\\a.mkv'],
      ['//SynologyNAS/Media', '/movies/a.mkv'],
      ['//SynologyNAS/Media', '\\\\EvilServer\\Share\\payload.mkv'],
      ['//SynologyNAS/Media', 'C:\\Windows\\System32\\cmd.exe'],
      ['//SynologyNAS/Media', 'Z:movies\\a.mkv'],
    ];
    for (const [base, ...parts] of traversalJoinCases) {
      const res = joinContainedPath(base, ...parts);
      assert.equal(res.ok, false, `Expected PATH_TRAVERSAL_REJECTED for join: ${JSON.stringify([base, ...parts])}`);
      if (!res.ok) {
        assert.equal(res.code, 'PATH_TRAVERSAL_REJECTED', `Expected PATH_TRAVERSAL_REJECTED for join: ${JSON.stringify([base, ...parts])}`);
      }
    }
    assert.equal(joinRelativePath('', '/etc/passwd').ok, false);
    assert.equal(joinRelativePath('', 'C:/Windows/System32').ok, false);
    assert.equal(joinRelativePath('', '\\\\EvilServer\\Share\\a.mkv').ok, false);
  });

  it('rejects unmapped, disabled, and traversal targets via MediaLibrarySpikeService', async () => {
    const roots: readonly MediaRootConfig[] = [
      {
        rootId: DEFAULT_M1_ROOT_ID,
        label: 'Primary NAS Share',
        canonicalUncRoot: '\\\\SynologyNAS\\MediaLibrary',
        enabled: true,
      },
      {
        rootId: 'nas-disabled',
        label: 'Disabled Archive Share',
        canonicalUncRoot: '\\\\SynologyNAS\\Archive',
        enabled: false,
      },
    ];
    const service = new MediaLibrarySpikeService({
      baseDir: '/tmp/dsh-m1-roots-check',
      roots,
      items: [
        { mediaId: 'unmapped', rootId: 'unknown-root', relativePath: 'movies/a.mkv', label: 'u', scenario: 'basic' },
        { mediaId: 'disabled', rootId: 'nas-disabled', relativePath: 'movies/a.mkv', label: 'd', scenario: 'basic' },
        { mediaId: 'escape', rootId: DEFAULT_M1_ROOT_ID, relativePath: '../secret.mkv', label: 'e', scenario: 'basic' },
      ],
      fileProbe: async () => ({ ok: true }),
      opener: { async openPath() {}, async revealPath() {} },
    });

    const unmapped = await service.openMedia('unmapped');
    assert.equal(unmapped.ok, false);
    if (!unmapped.ok) assert.equal(unmapped.code, 'UNMAPPED_ROOT');

    const disabled = await service.openMedia('disabled');
    assert.equal(disabled.ok, false);
    if (!disabled.ok) assert.equal(disabled.code, 'DISABLED_ROOT');

    const escape = await service.openMedia('escape');
    assert.equal(escape.ok, false);
    if (!escape.ok) assert.equal(escape.code, 'PATH_TRAVERSAL_REJECTED');
  });
});

describe('MediaLibrarySpikeService Open, Reveal & Error Semantics (B2, B3, B4, B5)', () => {
  it('opens and reveals all M1 special-character and >260-char UNC scenarios via mediaId', async () => {
    const openedPaths: string[] = [];
    const revealedPaths: string[] = [];

    const service = new MediaLibrarySpikeService({
      baseDir: '/tmp/dsh-m1-test-home',
      configuredUncRoot: '\\\\SynologyNAS\\MediaLibrary',
      fileProbe: async () => ({ ok: true }),
      opener: {
        async openPath(targetPath) {
          openedPaths.push(targetPath);
        },
        async revealPath(targetPath) {
          revealedPaths.push(targetPath);
        },
      },
    });

    const status = service.getSpikeStatus();
    assert.equal(status.nodeSqliteAvailable, true);
    assert.equal(status.activeUncRoot, '//SynologyNAS/MediaLibrary');
    assert.ok(status.localDatabasePath.endsWith(path.join('media-library', 'library.sqlite3')));
    assert.ok(!status.localDatabasePath.startsWith('\\\\'));

    const targetIds = [
      'm1-basic-mkv',
      'm1-spaces-mp4',
      'm1-cjk-mkv',
      'm1-comma-mkv',
      'm1-long-path-mkv',
    ];

    for (const mediaId of targetIds) {
      const openRes = await service.openMedia(mediaId);
      assert.equal(openRes.ok, true, `openMedia failed for ${mediaId}`);
      const revealRes = await service.revealMedia(mediaId);
      assert.equal(revealRes.ok, true, `revealMedia failed for ${mediaId}`);
    }

    assert.equal(openedPaths.length, 5);
    assert.equal(revealedPaths.length, 5);

    // Check spaces
    assert.ok(openedPaths[1]?.includes('Folder With Spaces/Sample Video With Spaces.mp4'));
    // Check CJK
    assert.ok(openedPaths[2]?.includes('动画归档/测试目录/中文文件名测试_01.mkv'));
    // Check comma
    assert.ok(revealedPaths[3]?.includes('director, cut/part 1, scene 2 [1080p].mkv'));
    // Check long path > 260 characters
    assert.ok((openedPaths[4]?.length ?? 0) > 260);
  });

  it('rejects raw UNC paths passed as mediaId and returns structured error codes for NAS failures', async () => {
    const service = new MediaLibrarySpikeService({
      baseDir: '/tmp/dsh-m1-test-home',
      configuredUncRoot: '\\\\SynologyNAS\\MediaLibrary',
      fileProbe: async (resolvedPath) => {
        if (resolvedPath.includes('__non_existent_m1_spike_target__')) {
          return {
            ok: false,
            code: 'FILE_NOT_FOUND',
            message: `Missing file: ${resolvedPath}`,
          };
        }
        return { ok: true };
      },
      opener: {
        async openPath() {
          throw new Error('PotPlayer launch failed');
        },
        async revealPath() {},
      },
    });

    // Attempting to pass a raw UNC path instead of a registered mediaId
    const rawPathAttempt = await service.openMedia(
      '\\\\SynologyNAS\\MediaLibrary\\movies\\sample-basic.mkv',
    );
    assert.equal(rawPathAttempt.ok, false);
    if (!rawPathAttempt.ok) {
      assert.equal(rawPathAttempt.code, 'UNKNOWN_MEDIA_ID');
    }

    // Missing file scenario
    const missingRes = await service.openMedia('m1-missing-file');
    assert.equal(missingRes.ok, false);
    if (!missingRes.ok) {
      assert.equal(missingRes.code, 'FILE_NOT_FOUND');
    }

    // Opener failure scenario
    const openerFailRes = await service.openMedia('m1-basic-mkv');
    assert.equal(openerFailRes.ok, false);
    if (!openerFailRes.ok) {
      assert.equal(openerFailRes.code, 'OPENER_FAILED');
    }
  });

  it('classifies ENOENT, EACCES, and ETIMEDOUT/EHOSTUNREACH errors and respects local m1-spike.json overrides', async () => {
    const enoent = Object.assign(new Error('no such file'), { code: 'ENOENT' });
    assert.equal(classifyFsError(enoent, '\\\\NAS\\Share\\a.mkv').code, 'FILE_NOT_FOUND');

    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    assert.equal(classifyFsError(eacces, '\\\\NAS\\Share\\a.mkv').code, 'PERMISSION_DENIED');

    const etimedout = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    assert.equal(
      classifyFsError(etimedout, '\\\\NAS\\Share\\a.mkv').code,
      'NAS_OFFLINE_OR_TIMEOUT',
    );

    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-m1-override-'));
    try {
      const dataDir = path.join(tmpBase, 'media-library');
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'm1-spike.json'),
        JSON.stringify({
          uncRoot: '\\\\CustomNAS\\RealShare',
        }),
        'utf8',
      );

      const service = new MediaLibrarySpikeService({
        baseDir: tmpBase,
        fileProbe: async () => ({ ok: true }),
        opener: {
          async openPath() {},
          async revealPath() {},
        },
      });

      const status = service.getSpikeStatus();
      assert.equal(status.activeUncRoot, '//CustomNAS/RealShare');

      const openRes = await service.openMedia('m1-basic-mkv');
      assert.equal(openRes.ok, true);
      if (openRes.ok) {
        assert.equal(
          openRes.resolvedUncPath,
          '//CustomNAS/RealShare/movies/sample-basic.mkv',
        );
      }
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('probes real missing path via defaultUncFileProbe without hanging', async () => {
    const res = await defaultUncFileProbe('/nonexistent-dsh-m1-path/missing.mkv', 200);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'FILE_NOT_FOUND');
  });

  it('produces self-contained bundle/lib/typert.{host,remote-client}.js manifests matching @Remote methods 1:1', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../..');
    const harnessCandidates = [
      process.env.DSH_HARNESS_DIR,
      process.env.DSH_CHECKOUT,
      path.resolve(repoRoot, '../deepseek-harness'),
      path.join(os.homedir(), 'projects/project/deepseek-harness'),
      path.join(os.homedir(), 'projects/deepseek-harness'),
    ].filter((candidate): candidate is string => Boolean(candidate));
    const harnessDir = harnessCandidates.find((dir) =>
      fs.existsSync(path.join(dir, 'packages/typert/loader/src/index.ts')),
    );
    assert.ok(
      harnessDir,
      `deepseek-harness not found (set DSH_HARNESS_DIR or DSH_CHECKOUT); checked: ${harnessCandidates.join(', ')}`,
    );

    const { TYPERT } = await import(
      pathToFileURL(path.join(repoRoot, 'bundle/lib/typert.host.js')).href
    );
    const { validateTypertManifest } = await import(
      pathToFileURL(path.join(harnessDir, 'packages/typert/loader/src/index.ts')).href
    );
    const validated = validateTypertManifest(
      '@deepseek-ai/dsh-experimental-media-library',
      TYPERT,
    );
    assert.equal(validated.package, '@deepseek-ai/dsh-experimental-media-library');
    assert.equal(validated.face, 'host');

    const remoteSource = fs.readFileSync(path.join(repoRoot, 'src/remote.ts'), 'utf8');
    const declaredMethods = [...remoteSource.matchAll(/@Remote\(['"]([^'"]+)['"]\)/g)]
      .map((match) => `@deepseek-ai/dsh-experimental-media-library#mediaLibrary/${match[1]}`)
      .sort();
    assert.equal(declaredMethods.length, 55);

    const hostMethods = validated.invocations
      .map((inv: { id: string }) => inv.id)
      .sort();
    assert.deepEqual(hostMethods, declaredMethods);

    for (const inv of validated.invocations) {
      for (const param of inv.parameters ?? []) {
        if (param?.codec?.create) assert.ok(param.codec.create());
        if (param?.strictCodec?.create) assert.ok(param.strictCodec.create());
      }
      if (inv.result?.create) assert.ok(inv.result.create());
    }

    const { TYPERT_REMOTE } = await import(
      pathToFileURL(path.join(repoRoot, 'bundle/lib/typert.remote-client.js')).href
    );
    const clientMethods = TYPERT_REMOTE.descriptors
      .map((inv: { id: string }) => inv.id)
      .sort();
    assert.deepEqual(clientMethods, declaredMethods);
  });
});
