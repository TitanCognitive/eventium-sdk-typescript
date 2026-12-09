import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      // The published examples import '@eventium/sdk', exactly as a user
      // would. Resolving it to the local source is what lets the test suite
      // execute them instead of only displaying them.
      '@eventium/sdk': fileURLToPath(new URL('./src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Live tests reach the real gateway; `npm test` excludes them, and
    // `npm run test:live` runs them on purpose.
    exclude: ['**/node_modules/**', '**/*.live.test.ts'],
    testTimeout: 15_000,
  },
});
