import { defineConfig } from '@playwright/test';
import path from 'node:path';

const chromeExecutable = process.env.PLAYWRIGHT_CHROME_EXECUTABLE
  ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'test-results/e2e-html' }]],
  outputDir: 'test-results/e2e',
  globalSetup: './scripts/e2e/global-setup.cjs',
  globalTeardown: './scripts/e2e/global-teardown.cjs',
  use: {
    baseURL: 'http://127.0.0.1:4200',
    browserName: 'chromium',
    launchOptions: {
      executablePath: chromeExecutable,
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  webServer: {
    command: 'npm.cmd --prefix frontend run start -- --host 127.0.0.1 --port 4200',
    url: 'http://127.0.0.1:4200',
    cwd: path.resolve(__dirname),
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
