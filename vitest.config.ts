import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      'bsv-kit/bsv/react': fileURLToPath(new URL('./packages/bsv/src/react.ts', import.meta.url)),
      'bsv-kit/bsv': fileURLToPath(new URL('./packages/bsv/src/index.ts', import.meta.url)),
      'bsv-kit/testing': fileURLToPath(new URL('./packages/grist/src/testing.ts', import.meta.url)),
      'bsv-kit/grist': fileURLToPath(new URL('./packages/grist/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    // Real key and signature work runs many times slower on a busy host: the default 5 s refused sound tests.
    testTimeout: 30_000,
    include: ['packages/*/tests/**/*.test.{ts,tsx}', 'examples/*/tests/**/*.test.ts', 'scripts/*.test.mjs'],
  },
});
