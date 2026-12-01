import { defineConfig } from 'vitest/config';

const execArgv = process.allowedNodeEnvironmentFlags.has('--webstorage')
  ? ['--no-webstorage']
  : [];

export default defineConfig({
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
