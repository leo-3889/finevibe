import { defineConfig } from 'vitest/config';

// The contained E2E run: launch the real Electron app in `Dockerfile.e2e`.
// Kept out of `vitest.config.ts` (which excludes `src/e2e/**`) so `npm test`
// stays a unit suite that never spawns Electron.
export default defineConfig({
  test: {
    include: ['src/e2e/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    // One app at a time: each test launches its own Electron process.
    maxWorkers: 1,
    // Boot + first paint, not a unit test.
    testTimeout: 120_000,
    hookTimeout: 120_000,
    globals: true,
    exclude: ['**/node_modules/**', '**/.flake-tmp/**', '**/dist/**'],
  },
});
