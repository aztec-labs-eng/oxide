import { defineConfig, devices } from '@playwright/test';

// Post-deploy smoke. Hits the live CloudFront FQDNs of the synced static sites
// (and a developer can run it locally against any URL set in env). No
// `webServer` block — we're testing what's already deployed, not building.
export default defineConfig({
  testDir: './tests',
  testMatch: /post-deploy\.spec\.ts$/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? 'line' : 'list',
  use: {
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
