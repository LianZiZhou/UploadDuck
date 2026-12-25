import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { include: ['test/**/*.test.ts', 'test/**/*.test.tsx'], exclude: ['test/e2e/**', 'node_modules/**'], testTimeout: 20_000, hookTimeout: 40_000, pool: 'forks', maxWorkers: 6 },
})
