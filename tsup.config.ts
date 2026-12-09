import { defineConfig } from 'tsup';

// Dual ESM + CJS output, because "modern Node" in practice still means both:
// an ESM-only package cannot be `require`d from the large amount of existing
// CommonJS, and a CJS-only one is awkward in a browser bundle. The JSON
// contract is inlined into each format so neither build reads a file at
// runtime, which is what makes the package work unchanged in a browser or an
// edge runtime.
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  outExtension: ({ format }) => ({ js: format === 'cjs' ? '.cjs' : '.js' }),
  dts: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  target: 'node18',
  platform: 'neutral',
  loader: { '.json': 'json' },
});
