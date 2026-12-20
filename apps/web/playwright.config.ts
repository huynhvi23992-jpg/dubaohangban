import { defineConfig, devices } from '@playwright/test';

/**
 * End-to-end tests run against a running stack (web + API + worker + ML + Postgres + Redis + S3).
 * Set E2E_BASE_URL to the web URL; nothing here starts services or holds credentials.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    trace: 'off',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], launchOptions: process.env.PW_CHROMIUM_PATH ? { executablePath: process.env.PW_CHROMIUM_PATH } : {} } }],
});
