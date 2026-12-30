import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  timeout: 45000,
  workers: 1,
  webServer: [
    ...(!process.env.DASHBOARD_TEST_URL
      ? [
          {
            command: 'pnpm dev',
            env: { BROWSER: 'none' },
            url: 'http://127.0.0.1:5173',
            reuseExistingServer: !process.env.CI,
          },
        ]
      : []),
    {
      command: 'pnpm dev --port 5189',
      url: 'http://127.0.0.1:5189',
      env: {
        NEXT_DIST_DIR: '.next-session', NEXT_PUBLIC_AUTH_MODE: 'session', BROWSER: 'none',
        NEXT_PUBLIC_SITE_URL: 'https://scope.example.test', API_URL: 'http://127.0.0.1:5191',
      },
    },
  ],
  use: {
    baseURL: process.env.DASHBOARD_TEST_URL || 'http://127.0.0.1:5173',
    launchOptions: { executablePath: process.env.CHROMIUM_PATH },
  },
});
