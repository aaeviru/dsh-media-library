import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runLintRules } from '../../scripts/lint-rules.ts';

describe('Static Lint Rules Gate (Issue #28)', () => {
  it('passes cleanly on the current repository', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..', '..');
    const res = runLintRules(repoRoot);
    assert.equal(res.ok, true, `Unexpected violations:\n${res.violations.join('\n')}`);
  });

  it('catches hardcoded colors, native <select>, multiline/quoted/trailing-comma RPC raw paths, UNC literals, and bare home dirs without false positives', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lint-rules-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src', 'client'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });

      const sampleUncLine = "export const hint = 'e.g. \\\\\\\\SynologyNAS\\\\Media';\n";

      // Allowed: locales.ts placeholder, single-backslash ordinary string, commented-out RPC, string value containing "uncPath:", and ternary value referencing uncPath.
      fs.writeFileSync(path.join(tmpDir, 'src', 'client', 'locales.ts'), sampleUncLine);
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'client', 'safe.ts'),
        [
          "export const label = '\\\\foo\\bar';",
          '// void mediaLibrary.fetchIngestionMetadata({ tempPath: x });',
          '// export const commentedRaw = String.raw`\\\\NAS\\Share`;',
          'export const trailingComment = 1; // String.raw`\\\\NAS\\Share`',
          'export const propDivision = obj.of / 2; // String.raw`\\\\NAS\\Share`',
          'void mediaLibrary.searchMedia({ text: "show uncPath: examples" });',
          'void mediaLibrary.searchMedia({ text: uncPath ? uncPath : "" });',
        ].join('\n') + '\n',
      );
      const cleanRes = runLintRules(tmpDir);
      assert.equal(cleanRes.ok, true, `Expected safe fixtures to pass, got:\n${cleanRes.violations.join('\n')}`);

      // Inject violations covering every form.
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'client', 'bad.module.css'),
        '.card { color: #ff00aa; background: rgba(0, 0, 0, 0.5); }\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'client', 'BadPanel.tsx'),
        [
          sampleUncLine.trim(),
          'export function getSlashRe() { return /* note */ /[/*]/; }',
          'export const rawUnc = String.raw`\\\\NAS\\Share`;',
          'export const multilineRawUnc = String.raw`',
          '  \\\\NAS\\Share',
          '`;',
          'export function BadPanel(tempPath: string) {',
          '  void mediaLibrary.fetchIngestionMetadata({',
          '    tempPath,',
          '  },);',
          '  void mediaLibrary.fetchIngestionMetadata({ "}": 0, tempPath });',
          '  void mediaLibrary.fetchIngestionMetadata({ "tempPath" /* staging */: tempPath });',
          '  void mediaLibrary.fetchIngestionMetadata({',
          '    "tempPath"',
          '      : tempPath,',
          '  });',
          '  void mediaLibrary.reviewIngestion({',
          '    uncPath: tempPath,',
          '  });',
          '  return <select><option>x</option></select>;',
          '}',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'host-bad.ts'),
        "export const home = '/home/alice';\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, 'scripts', 'bad-helper.mjs'),
        "export const win = 'C:\\\\Users\\\\bob\\\\file.txt';\n",
      );

      const res = runLintRules(tmpDir);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes('hardcoded color')));
      assert.ok(res.violations.some((v) => v.includes('forbidden native <select>')));
      assert.equal(
        res.violations.filter((v) => v.includes('BadPanel.tsx') && v.includes('forbidden raw UNC literal')).length,
        3,
      );
      assert.equal(
        res.violations.filter((v) => v.includes('forbidden raw path field in client RPC call')).length,
        5,
      );
      assert.ok(res.violations.some((v) => v.includes('src/host-bad.ts') && v.includes('hardcoded machine path')));
      assert.ok(res.violations.some((v) => v.includes('scripts/bad-helper.mjs') && v.includes('hardcoded machine path')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces Safe FS Gate: rejects raw rename/mkdir/ensureDir in src/ingestion and src/mutations (Issue #143 B5)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lint-safefs-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'src', 'ingestion'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'src', 'mutations'), { recursive: true });

      // Allowed: comments, string literals, and calls to fs-safe-ops helpers.
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'ingestion', 'safe.ts'),
        [
          '// await fileOps.rename(a, b);',
          '/* await fsp.mkdir(dir); */',
          'export const doc = "never call fileOps.ensureDir(x) directly";',
          'export async function ok() { return moveFileNoOverwrite("a", "b", fileOps); }',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'fs-safe-ops.ts'),
        'export const impl = (a: string, b: string) => fsp.rename(a, b);\n',
      );
      const cleanRes = runLintRules(tmpDir);
      assert.equal(cleanRes.ok, true, `Expected safe FS fixtures to pass, got:\n${cleanRes.violations.join('\n')}`);

      // Forbidden raw FS calls in ingestion and mutations.
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'ingestion', 'bad-commit.ts'),
        [
          'export async function bad(fileOps: any) {',
          '  await fileOps.ensureDir("/tmp/x");',
          '  await fileOps',
          '    .rename("/tmp/a", "/tmp/b");',
          '}',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'mutations', 'bad-mut.ts'),
        [
          'export async function bad(fsp: any, fs: any) {',
          '  await fsp.rename("a", "b");',
          '  fs.mkdirSync("c");',
          '}',
        ].join('\n') + '\n',
      );

      const res = runLintRules(tmpDir);
      assert.equal(res.ok, false);
      assert.equal(
        res.violations.filter((v) => v.includes('Safe FS Gate')).length,
        4,
        `Expected 4 Safe FS violations, got:\n${res.violations.join('\n')}`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces Layer Dependency Gate: blocks upward/cycle/node:* imports across domain, db, search, and mutations (Issue #146 B6)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lint-layers-'));
    try {
      for (const dir of ['domain', 'db', 'tags', 'search', 'mutations', 'performers', 'runtime', 'client']) {
        fs.mkdirSync(path.join(tmpDir, 'src', dir), { recursive: true });
      }

      // Allowed imports: domain -> domain + type-only types.ts; db -> domain/fs-safe-ops; search -> domain/db; mutations -> domain/db.
      // Includes ASI local `export { x }` right before `import type` and string literals mentioning imports.
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'domain', 'ok.ts'),
        [
          "import { helper } from './helper.ts';",
          'export { helper }',
          "import type { MediaRootConfig } from '../types.ts';",
          '// import fs from "node:fs";',
          'export const prose = "import fs from \'node:fs\'";',
          'export type T = MediaRootConfig;',
          'export const x = helper;',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'db', 'ok.ts'),
        "import { x } from '../domain/ok.ts';\nexport const y = x;\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'tags', 'ok.ts'),
        "import { y } from '../db/ok.ts';\nexport const t = y;\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'search', 'ok.ts'),
        "import { y } from '../db/ok.ts';\nexport const z = y;\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'runtime', 'ok.ts'),
        "import { y } from '../db/ok.ts';\nexport const rt = y;\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'mutations', 'ok.ts'),
        "import { y } from '../db/ok.ts';\nexport const m = y;\n",
      );

      const cleanRes = runLintRules(tmpDir);
      assert.equal(cleanRes.ok, true, `Expected clean layer fixtures to pass, got:\n${cleanRes.violations.join('\n')}`);

      // Inject 9 distinct layer violations (including bare builtins, external packages, and static template dynamic imports).
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'domain', 'bad.ts'),
        [
          "import fs from 'node:fs';",
          "import legacyFs from 'fs';",
          "import { z } from 'zod';",
          "import { y } from '../db/ok.ts';",
          'export const dyn = () => import(`node:path`);',
          'export const bad = [fs, legacyFs, z, y, dyn];',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'db', 'bad.ts'),
        "import { m } from '../mutations/ok.ts';\nexport const bad = m;\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'search', 'bad.ts'),
        [
          "import { m } from '../mutations/ok.ts';",
          "export { x } from '../client/ok.ts';",
          'export const bad = m;',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'tags', 'bad.ts'),
        [
          "import { m } from '../mutations/ok.ts';",
          "import { p } from '../performers/index.ts';",
          'export const bad = [m, p];',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'runtime', 'bad.ts'),
        [
          "import { m } from '../mutations/ok.ts';",
          "import { p } from '../performers/index.ts';",
          "import { b } from '../backfill/index.ts';",
          "import { z } from '../search/ok.ts';",
          "import { c } from '../client/ok.ts';",
          'export const bad = [m, p, b, z, c];',
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'src', 'mutations', 'bad.ts'),
        "import { z } from '../search/ok.ts';\nexport const bad = z;\n",
      );

      const res = runLintRules(tmpDir);
      assert.equal(res.ok, false);
      const layerViolations = res.violations.filter((v) => v.includes('Layer Dependency Gate'));
      assert.equal(
        layerViolations.length,
        16,
        `Expected 16 Layer Dependency Gate violations, got:\n${res.violations.join('\n')}`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
