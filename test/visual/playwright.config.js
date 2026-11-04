'use strict';

const path = require('node:path');
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
    testDir: __dirname,
    testMatch: '*.spec.js',
    timeout: 600000,
    updateSnapshots: 'none',
    expect: { timeout: 10000, toMatchSnapshot: { maxDiffPixels: 0 } },
    fullyParallel: false,
    workers: 1,
    retries: 0,
    forbidOnly: Boolean(process.env.CI),
    outputDir: path.resolve(__dirname, '../../test-results/visual'),
    snapshotPathTemplate: `${process.env.VISUAL_BASELINE_DIR || path.join(__dirname, 'snapshots')}/{platform}/{projectName}/{testFilePath}/{arg}{ext}`,
    reporter: [
        ['list'],
        [
            'html',
            { outputFolder: path.resolve(__dirname, '../../playwright-report'), open: 'never' },
        ],
    ],
    use: {
        actionTimeout: 10000,
        navigationTimeout: 30000,
        viewport: { width: 1920, height: 1080 },
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'light',
        reducedMotion: 'reduce',
        deviceScaleFactor: 1,
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
            ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
            : {},
    },
    projects: [{ name: 'chromium', use: { browserName: 'chromium' } }],
});
