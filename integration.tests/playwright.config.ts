import { devices, PlaywrightTestConfig } from '@playwright/test';

const config: PlaywrightTestConfig = {
    // Its own output directory: the root suite deletes `test-results` on start.
    outputDir: '../test-results/integration',
    // One test deliberately asserts a NEGATIVE matcher, so it waits out the
    // full 15 s expect timeout after its navigation. On a cold Windows runner
    // Firefox needs more than the old 45 s for navigation + that wait and the
    // test failed on the budget, not on the assertion.
    timeout: 90_000,
    expect: {
        timeout: 15_000
    },
    webServer: {
        command: 'npx http-server server -p 3457 -e html',
        port: 3457,
        timeout: 90_000,
        reuseExistingServer: true,
    },
    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
        {
            name: 'firefox',
            use: { ...devices['Desktop Firefox'] },
        },
        {
            name: 'webkit',
            use: { ...devices['Desktop Safari'] },
        },
    ],
    use: {
        headless: true,
        baseURL: 'http://localhost:3457',
        ignoreHTTPSErrors: true,
        trace: 'retain-on-failure',
    },
    reporter: [
        ['list'],
        ['html', { open: 'never' }],
    ],
};
export default config;
