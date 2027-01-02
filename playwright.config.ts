import { defineConfig } from '@playwright/test';

/**
 * E2E 冒煙（O4 / D-16：只做三條，mock 後端，不真打 AI/TTS）。
 * 本機：npm run e2e（首次需 npx playwright install chromium；
 * 或 PLAYWRIGHT_CHROMIUM_PATH=/path/to/chrome 指定既有 Chromium）。
 * CI：見 docs/ci/e2e.yml（複製到 .github/workflows/ 後啟用）。
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    serviceWorkers: 'block',
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH }
      : {},
  },
  webServer: {
    command:
      'npm run build -w web && npm run preview -w web -- --port 4173 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
