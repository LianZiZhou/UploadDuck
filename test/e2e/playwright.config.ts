import { defineConfig } from '@playwright/test'

/**
 * End-to-end tests of the real application against real servers: `npx playwright test -c test/e2e/playwright.config.ts`.
 * The setup builds the application into `.tmp/e2e/app`; `UPLOADDUCK_E2E_APP` names a finished build to test instead.
 */
export default defineConfig({
  testDir: '.', testMatch: '*.spec.ts', globalSetup: './support/setup.ts', outputDir: '../../.tmp/e2e/results',
  timeout: 180_000, expect: { timeout: 30_000 }, workers: 2, retries: 0, forbidOnly: Boolean(process.env.CI),
  reporter: [['list'], ['json', { outputFile: '../../.tmp/e2e/report.json' }]],
})
