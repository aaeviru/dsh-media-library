import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defineConfig, type UserConfig } from 'tsdown';

function resolveHarnessDir(): string {
  const candidates = [
    process.env.DSH_HARNESS_DIR,
    process.env.DSH_CHECKOUT,
    path.resolve(import.meta.dirname, '../deepseek-harness'),
    path.join(os.homedir(), 'projects/project/deepseek-harness'),
    path.join(os.homedir(), 'projects/deepseek-harness'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const found = candidates.find((dir) =>
    fs.existsSync(path.join(dir, 'packages/client/tsdown.client.ts')),
  );
  if (!found) {
    throw new Error(
      `tsdown.config.ts: deepseek-harness not found (set DSH_HARNESS_DIR or DSH_CHECKOUT); checked: ${candidates.join(', ')}`,
    );
  }
  return found;
}

const checkout = resolveHarnessDir();
const { clientBundle } = await import(
  pathToFileURL(path.join(checkout, 'packages/client/tsdown.client.ts')).href
);

const remoteSrcEntry = path.resolve(import.meta.dirname, 'lib/typert.remote-client.src.js');

const baseConfig = clientBundle(import.meta.dirname, ['lib/types/index.js'], {
  lib: {
    deps: {
      alwaysBundle: (specifier: string) =>
        !specifier.startsWith('node:') && specifier !== '@deepseek-ai/cordis',
    },
  },
  companions: [
    {
      name: '@deepseek-ai/dsh-experimental-media-library/typert',
      entry: {
        'typert.host': 'lib/typert.host.src.js',
        'typert.remote-client': 'lib/typert.remote-client.src.js',
      },
      outDir: 'lib',
      format: ['esm'],
      platform: 'node',
      target: 'es2024',
      fixedExtension: false,
      dts: false,
      clean: false,
      deps: {
        alwaysBundle: (specifier: string) => !specifier.startsWith('node:'),
      },
    },
  ],
});

export default defineConfig((inlineConfig) => {
  const configs: UserConfig[] =
    typeof baseConfig === 'function' ? baseConfig(inlineConfig) : baseConfig;
  return configs.map((cfg) => {
    if (cfg.platform === 'browser') {
      return {
        ...cfg,
        alias: {
          ...cfg.alias,
          '@deepseek-ai/dsh-experimental-media-library/remote': remoteSrcEntry,
        },
      };
    }
    return cfg;
  });
});
