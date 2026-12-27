import { availableParallelism } from 'node:os'
import { defineConfig } from 'vitest/config'

/** The computers of GitHub have three or four slow processors, and many tests start whole programs. */
const slow = Boolean(process.env.CI)

export default defineConfig({
  test: {
    // Never the Kerberos ticket of whoever runs the tests.
    env: { KRB5CCNAME: 'FILE:.tmp/no-ticket' },
    setupFiles: ['test/support/offline.ts'],
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'], exclude: ['test/e2e/**', 'node_modules/**'],
    testTimeout: slow ? 60_000 : 20_000, hookTimeout: slow ? 120_000 : 40_000, pool: 'forks',
    maxWorkers: slow ? Math.min(4, availableParallelism()) : 6, maxConcurrency: slow ? 2 : 5,
  },
})
