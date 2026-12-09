import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// The live suite needs its own config because the default one *excludes*
// `*.live.test.ts`, and a CLI path argument does not override an exclude.
// Keeping them separate means `npm test` can never accidentally reach the
// network, which is the property that matters.
export default defineConfig({
  resolve: {
    alias: {
      '@eventium/sdk': fileURLToPath(new URL('./src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.live.test.ts'],
    // A real gateway, a real chat turn: the default 15s is not enough.
    testTimeout: 200_000,
    hookTimeout: 60_000,
  },
});
