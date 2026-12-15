import { defineConfig } from '@playwright/test';

export default defineConfig({
  // Its own output directory: a root run would otherwise delete these traces.
  outputDir: '../../test-results/testids',
  testDir: './test',
  fullyParallel: true,
  retries: 1,
  timeout: 30000,
  expect: {
    timeout: 5000,
  },
  reporter: [
    ['list'],
  ],
});
