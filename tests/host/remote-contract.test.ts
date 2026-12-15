import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { TypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol';
import {
  MEDIA_LIBRARY_PACKAGE,
  MEDIA_LIBRARY_REMOTE_CONTRACT,
  type MediaLibraryRemoteMethodName,
} from '../../src/contracts/remote.ts';
import type { MediaLibraryNamespace } from '../../src/client/namespace.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function findHarnessDir(): string {
  const candidates = [
    process.env.DSH_HARNESS_DIR,
    process.env.DSH_CHECKOUT,
    path.resolve(REPO_ROOT, '../deepseek-harness'),
    path.join(os.homedir(), 'projects/project/deepseek-harness'),
    path.join(os.homedir(), 'projects/deepseek-harness'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const found = candidates.find((dir) =>
    fs.existsSync(path.join(dir, 'packages/typert/loader/src/index.ts')),
  );
  assert.ok(
    found,
    `deepseek-harness not found (set DSH_HARNESS_DIR or DSH_CHECKOUT); checked: ${candidates.join(', ')}`,
  );
  return found;
}

describe('Single-source Zod v4 RPC contract (Issue #108)', () => {
  it('keeps src/contracts/remote.ts pure (zero node:* imports) and src/client/namespace.ts derived', () => {
    const contractSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/contracts/remote.ts'), 'utf8');
    assert.equal(/\bfrom\s+['"]node:/.test(contractSrc), false, 'src/contracts/remote.ts must not import node:*');

    const namespaceSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/client/namespace.ts'), 'utf8');
    assert.match(namespaceSrc, /TypertRemoteNamespace\$mediaLibrary/);
    assert.ok(
      namespaceSrc.split(/\r?\n/).length <= 15,
      'src/client/namespace.ts should remain a concise derived type alias',
    );
  });

  it('matches all 43 @Remote methods in src/remote.ts 1:1 with dynamic source locations', async () => {
    const remoteSource = fs.readFileSync(path.join(REPO_ROOT, 'src/remote.ts'), 'utf8');
    const lines = remoteSource.split(/\r?\n/);
    const expectedLineByMethod = new Map<string, number>();

    for (let i = 0; i < lines.length; i++) {
      const match = /^\s*@Remote\(['"]([^'"]+)['"]\)/.exec(lines[i] ?? '');
      if (match && match[1]) {
        expectedLineByMethod.set(match[1], i + 1);
      }
    }

    const contractMethods = Object.keys(MEDIA_LIBRARY_REMOTE_CONTRACT).sort();
    const remoteMethods = [...expectedLineByMethod.keys()].sort();
    assert.equal(remoteMethods.length, 43);
    assert.deepEqual(contractMethods, remoteMethods);

    const { TYPERT } = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'bundle/lib/typert.host.js')).href
    )) as {
      TYPERT: {
        invocations: ReadonlyArray<{
          readonly method: string;
          readonly sourceLocation?: { readonly file: string; readonly line: number; readonly column: number };
        }>;
      };
    };

    for (const inv of TYPERT.invocations) {
      assert.equal(inv.sourceLocation?.file, 'src/remote.ts');
      assert.equal(
        inv.sourceLocation?.line,
        expectedLineByMethod.get(inv.method),
        `Expected live line number for ${inv.method}`,
      );
    }
  });

  it('passes real validateTypertManifest and exercises every codec, strictCodec, result, and JSON Schema projection', async () => {
    const harnessDir = findHarnessDir();
    const { validateTypertManifest } = (await import(
      pathToFileURL(path.join(harnessDir, 'packages/typert/loader/src/index.ts')).href
    )) as {
      validateTypertManifest: (pkgName: string, exported: unknown) => {
        package: string;
        face: string;
        invocations: ReadonlyArray<{
          id: string;
          method: string;
          parameters: ReadonlyArray<{
            name: string;
            acceptsUndefined?: true;
            codec: {
              create: () => { safeParse: (value: unknown) => { success: boolean } };
              jsonSchema?: Record<string, unknown>;
              jsonSchemaError?: string;
            };
            strictCodec?: {
              create: () => { safeParse: (value: unknown) => { success: boolean } };
              jsonSchema?: Record<string, unknown>;
              jsonSchemaError?: string;
            };
          }>;
          result: {
            create: () => { safeParse: (value: unknown) => { success: boolean } };
            jsonSchema?: Record<string, unknown>;
            jsonSchemaError?: string;
          };
        }>;
      };
    };

    const { TYPERT } = await import(
      pathToFileURL(path.join(REPO_ROOT, 'bundle/lib/typert.host.js')).href
    );
    const { TYPERT_REMOTE } = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'bundle/lib/typert.remote-client.js')).href
    )) as { TYPERT_REMOTE: TypertRemoteInfo };

    const validated = validateTypertManifest(MEDIA_LIBRARY_PACKAGE, TYPERT);
    assert.equal(validated.package, MEDIA_LIBRARY_PACKAGE);
    assert.equal(validated.face, 'host');
    assert.equal(validated.invocations.length, 43);

    for (const inv of validated.invocations) {
      assert.ok(inv.result.create(), `${inv.id} result.create() must return a Zod schema`);
      assert.equal(inv.result.jsonSchemaError, undefined, `${inv.id} result must not have jsonSchemaError`);
      assert.ok(inv.result.jsonSchema, `${inv.id} host result must project jsonSchema`);
      const resultJson = JSON.stringify(inv.result.jsonSchema);
      assert.equal(resultJson.includes('"$schema"'), false, `${inv.id} result jsonSchema must strip $schema`);
      assert.equal(resultJson.includes('"readOnly"'), false, `${inv.id} result jsonSchema must strip readOnly`);
      assert.equal(
        resultJson.includes('"additionalProperties":false'),
        false,
        `${inv.id} result jsonSchema must not inject additionalProperties: false (use io: 'input')`,
      );

      for (const param of inv.parameters) {
        assert.ok(param.codec.create(), `${inv.id}.${param.name} codec.create() must return a Zod schema`);
        assert.ok(param.strictCodec?.create(), `${inv.id}.${param.name} strictCodec.create() must return a Zod schema`);
        assert.equal(param.codec.jsonSchemaError, undefined, `${inv.id}.${param.name} must not have jsonSchemaError`);
        assert.ok(param.codec.jsonSchema, `${inv.id}.${param.name} must project jsonSchema`);
        const paramJson = JSON.stringify(param.codec.jsonSchema);
        assert.equal(paramJson.includes('"$schema"'), false, `${inv.id}.${param.name} must strip $schema`);
        assert.equal(paramJson.includes('"readOnly"'), false, `${inv.id}.${param.name} must strip readOnly`);
      }

      const endpoint = `mediaLibrary/${inv.method}`;
      const remoteMethod = TYPERT_REMOTE.methods[endpoint];
      assert.ok(remoteMethod, `TYPERT_REMOTE.methods must expose ${endpoint}`);
      assert.ok(remoteMethod.result.create(), `${endpoint} remote result.create()`);

      for (const strict of [false, true]) {
        const inputView = remoteMethod.input({ strict });
        assert.equal(inputView.jsonSchemaError, undefined, `${endpoint} input(strict=${strict}) jsonSchemaError`);
        assert.ok(inputView.jsonSchema, `${endpoint} input(strict=${strict}) jsonSchema`);
        assert.ok(inputView.create(), `${endpoint} input(strict=${strict}) create()`);
      }
    }
  });

  it('enforces optionality, strict object boundaries, and discriminated unions across codecs', async () => {
    const { TYPERT_REMOTE } = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'bundle/lib/typert.remote-client.js')).href
    )) as { TYPERT_REMOTE: TypertRemoteInfo };

    type Parseable = { safeParse: (value: unknown) => { success: boolean } };

    // 1. Optional input methods accept undefined and omit 'input' from JSON Schema required[]
    const optionalMethods: readonly MediaLibraryRemoteMethodName[] = [
      'listTags',
      'searchMedia',
      'importTagStudioCopy',
      'createBackup',
      'listPerformerReviewQueue',
    ];
    for (const methodName of optionalMethods) {
      const m = TYPERT_REMOTE.methods[`mediaLibrary/${methodName}`];
      assert.ok(m, `Expected ${methodName}`);
      const param = m.parameters[0];
      assert.equal(param?.acceptsUndefined, true, `${methodName} must declare acceptsUndefined: true`);
      assert.equal((m.input().create() as unknown as Parseable).safeParse({}).success, true);
      const req = (m.input().jsonSchema as { required?: string[] } | undefined)?.required ?? [];
      assert.deepEqual(req, [], `${methodName} input must not be required`);
    }

    // 2. Named primitive parameter methods (`openMedia`, `revealMedia`) require `mediaId`
    for (const methodName of ['openMedia', 'revealMedia'] as const) {
      const m = TYPERT_REMOTE.methods[`mediaLibrary/${methodName}`];
      assert.ok(m);
      const req = (m.input().jsonSchema as { required?: string[] } | undefined)?.required ?? [];
      assert.deepEqual(req, ['mediaId']);
      assert.equal((m.input().create() as unknown as Parseable).safeParse({ mediaId: '42' }).success, true);
      assert.equal((m.input().create() as unknown as Parseable).safeParse({}).success, false);
    }

    // 3. Strict input schemas reject unknown raw path keys on moveMedia, deleteMedia, fetchBackfillMetadata, applyMediaBackfill
    //    AND project `additionalProperties: false`, while non-strict input objects do NOT inject `additionalProperties: false`.
    const strictInputMethods: readonly MediaLibraryRemoteMethodName[] = [
      'moveMedia',
      'deleteMedia',
      'fetchBackfillMetadata',
      'applyMediaBackfill',
    ];
    for (const methodName of strictInputMethods) {
      const codec = TYPERT_REMOTE.methods[`mediaLibrary/${methodName}`]?.parameters[0]?.codec;
      assert.ok(codec && codec.mode === 'strict', `${methodName} must use a strict codec`);
      const paramSchema = codec.jsonSchema as { additionalProperties?: unknown } | undefined;
      assert.equal(
        paramSchema?.additionalProperties,
        false,
        `${methodName} strict input JSON Schema must preserve additionalProperties: false`,
      );
    }

    const nonStrictInputMethods: readonly MediaLibraryRemoteMethodName[] = [
      'listTags',
      'searchMedia',
      'createTag',
      'reviewIngestion',
      'upsertPerformerAlias',
    ];
    for (const methodName of nonStrictInputMethods) {
      const codec = TYPERT_REMOTE.methods[`mediaLibrary/${methodName}`]?.parameters[0]?.codec;
      assert.ok(codec && codec.mode === 'strict', `${methodName} must use a strict codec`);
      const paramSchema = codec.jsonSchema as { additionalProperties?: unknown } | undefined;
      assert.notEqual(
        paramSchema?.additionalProperties,
        false,
        `${methodName} non-strict input JSON Schema must not inject additionalProperties: false`,
      );
    }

    const applyCodec = TYPERT_REMOTE.methods['mediaLibrary/applyMediaBackfill']?.parameters[0]?.codec;
    assert.ok(applyCodec && applyCodec.mode === 'strict');
    const decisionBranches = (
      applyCodec.jsonSchema as {
        properties?: { performerDecisions?: { items?: { anyOf?: Array<{ additionalProperties?: unknown }> } } };
      }
    )?.properties?.performerDecisions?.items?.anyOf;
    assert.equal(decisionBranches?.length, 4);
    for (const branch of decisionBranches ?? []) {
      assert.equal(branch.additionalProperties, false);
    }

    const fetchBackfillParam = TYPERT_REMOTE.methods['mediaLibrary/fetchBackfillMetadata']?.input().create() as unknown as Parseable;
    assert.equal(fetchBackfillParam.safeParse({ input: { mediaId: '1' } }).success, true);
    assert.equal(fetchBackfillParam.safeParse({ input: { mediaId: '1', uncPath: '\\\\NAS\\Share\\a.mp4' } }).success, false);

    const applyBackfillParam = TYPERT_REMOTE.methods['mediaLibrary/applyMediaBackfill']?.input().create() as unknown as Parseable;
    assert.equal(
      applyBackfillParam.safeParse({
        input: {
          mediaId: '1',
          expectedRevision: 2,
          performerDecisions: [
            { rawName: 'A', mode: 'auto', tagId: 10 },
            { rawName: 'B', mode: 'bind_existing', tagId: 11, rememberRule: true, rulePolicy: 'auto' },
            { rawName: 'C', mode: 'create_performer_tag', newTagName: 'C', rememberRule: false },
            { rawName: 'D', mode: 'skip' },
          ],
        },
      }).success,
      true,
    );
    assert.equal(
      applyBackfillParam.safeParse({
        input: {
          mediaId: '1',
          expectedRevision: 2,
          performerDecisions: [{ rawName: 'D', mode: 'skip', extra: true }],
        },
      }).success,
      false,
    );

    // 4. Discriminated union & nullable results validate both branches
    const actionResult = TYPERT_REMOTE.methods['mediaLibrary/openMedia']?.result.create() as unknown as Parseable;
    assert.equal(
      actionResult.safeParse({
        ok: true,
        mediaId: '1',
        action: 'open',
        resolvedUncPath: '\\\\NAS\\Share\\a.mp4',
        elapsedMs: 12,
      }).success,
      true,
    );
    assert.equal(
      actionResult.safeParse({
        ok: false,
        mediaId: '1',
        action: 'open',
        code: 'FILE_NOT_FOUND',
        message: 'missing',
        elapsedMs: 5,
      }).success,
      true,
    );
    assert.equal(actionResult.safeParse({ ok: false, mediaId: '1', action: 'open', code: 'BOGUS' }).success, false);

    const getMediaResult = TYPERT_REMOTE.methods['mediaLibrary/getMedia']?.result.create() as unknown as Parseable;
    assert.equal(getMediaResult.safeParse(null).success, true);

    // Compile-time check that MediaLibraryNamespace keys match contract keys 1:1
    type KeysMatch =
      Exclude<keyof MediaLibraryNamespace, MediaLibraryRemoteMethodName> extends never
        ? Exclude<MediaLibraryRemoteMethodName, keyof MediaLibraryNamespace> extends never
          ? true
          : never
        : never;
    const keysMatch: KeysMatch = true;
    assert.equal(keysMatch, true);

    // Generated .d.ts parity with @deepseek-ai/dsh-typert-generator:
    // host face emits `TYPERT: unknown`, remote-client face emits typed `TypertRemoteInfo<...>`.
    const hostDts = fs.readFileSync(path.join(REPO_ROOT, 'bundle/lib/typert.host.d.ts'), 'utf8');
    const remoteClientDts = fs.readFileSync(path.join(REPO_ROOT, 'bundle/lib/typert.remote-client.d.ts'), 'utf8');
    assert.match(hostDts, /export declare const TYPERT: unknown/);
    assert.match(remoteClientDts, /export declare const TYPERT_REMOTE: TypertRemoteInfo</);
  });
});
