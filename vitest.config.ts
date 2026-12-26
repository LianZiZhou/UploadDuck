import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Never the Kerberos ticket of whoever runs the tests.
    env: { KRB5CCNAME: 'FILE:.tmp/no-ticket' },
    setupFiles: ['test/support/offline.ts'],
    include: ['test/**/*.test.ts', 'test/**/*.test.tsx'], exclude: ['test/e2e/**', 'node_modules/**'],
    testTimeout: 20_000, hookTimeout: 40_000, pool: 'forks', maxWorkers: 6,
  },
})
