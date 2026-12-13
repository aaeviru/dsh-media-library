import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

function resolveHarnessDir(): string {
  const candidates = [
    process.env.DSH_HARNESS_DIR,
    process.env.DSH_CHECKOUT,
    path.resolve(import.meta.dirname, '../deepseek-harness'),
    path.join(os.homedir(), 'projects/project/deepseek-harness'),
    path.join(os.homedir(), 'projects/deepseek-harness'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const found = candidates.find((dir) =>
    fs.existsSync(path.join(dir, 'packages/client/ui-primitives/src/client/index.ts')),
  );
  if (!found) {
    throw new Error(
      `vitest.client.config.ts: deepseek-harness not found (set DSH_HARNESS_DIR or DSH_CHECKOUT); checked: ${candidates.join(', ')}`,
    );
  }
  return found;
}

const harnessDir = resolveHarnessDir();

const execArgv = process.allowedNodeEnvironmentFlags.has('--webstorage')
  ? ['--no-webstorage']
  : [];

export default defineConfig({
  resolve: {
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives/client': path.join(
        harnessDir,
        'packages/client/ui-primitives/src/client/index.ts',
      ),
    },
  },
  test: {
    include: ['tests/client/**/*.client.spec.tsx'],
    css: {
      modules: {
        classNameStrategy: 'non-scoped',
      },
    },
    execArgv,
  },
});
