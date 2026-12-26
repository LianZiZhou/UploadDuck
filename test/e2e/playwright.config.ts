import { defineConfig } from '@playwright/test'
import { join } from 'node:path'
import { WORK } from './support/folders.ts'

/**
 * End-to-end tests of the real application against real servers: `npm run test:e2e`.
 * The setup builds the application into `.tmp/e2e/app`; `UPLOADDUCK_E2E_APP` names a finished build such as `dist` to test instead.
 * `UPLOADDUCK_E2E_WORK` replaces the folder `.tmp/e2e`, so that several runs do not get in each other's way.
 */
export default defineConfig({
  testDir: '.', testMatch: '*.spec.ts', globalSetup: './support/setup.ts', outputDir: join(WORK, 'results'),
  timeout: 180_000, expect: { timeout: 30_000 }, workers: 2, retries: 0, forbidOnly: Boolean(process.env.CI),
  reporter: [['list'], ['json', { outputFile: join(WORK, 'report.json') }]],
})
