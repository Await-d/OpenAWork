import { defineConfig } from '@playwright/test';

// Web 与桌面共用 Playwright 安装，但用例、产物和启动方式相互独立。
export default defineConfig({
  testDir: './e2e-web',
  globalSetup: './e2e-web/global-setup.ts',
  outputDir: './test-results-web',
  timeout: 180_000,
  expect: { timeout: 30_000 },
  workers: 1,
  retries: 0,
  use: {
    browserName: 'chromium',
    locale: 'zh-CN',
    serviceWorkers: 'block',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
