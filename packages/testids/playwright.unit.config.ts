import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test',
  // Fixtures are inputs for the harness (some of them are themselves named
  // *.test.tsx on purpose), never collected as tests.
  testIgnore: '**/fixtures/**',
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
