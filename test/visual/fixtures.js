'use strict';
/* global RED, $, document */

const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test: base, expect } = require('@playwright/test');

const test = base.extend({
    editorURL: [
        // Playwright requires an object pattern even when there are no fixture dependencies.
        // eslint-disable-next-line no-empty-pattern
        async ({}, use) => {
            const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-red-visual-'));
            // Do not inherit provider credentials, NODE_OPTIONS or a user's Node-RED settings.
            const env = Object.fromEntries(
                [
                    'PATH',
                    'SystemRoot',
                    'WINDIR',
                    'ComSpec',
                    'PATHEXT',
                    'TMP',
                    'TEMP',
                    'TMPDIR',
                    'LANG',
                    'LC_ALL',
                    'TZ',
                    'HOME',
                    'USERPROFILE',
                ]
                    .filter((key) => process.env[key] !== undefined)
                    .map((key) => [key, process.env[key]]),
            );
            const child = fork(path.join(__dirname, 'server.js'), [userDir], {
                env,
                stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
            });
            let output = '';
            child.stdout.on('data', (chunk) => {
                output += chunk;
            });
            child.stderr.on('data', (chunk) => {
                output += chunk;
            });
            try {
                const url = await new Promise((resolve, reject) => {
                    const timer = setTimeout(
                        () => reject(new Error(`Editor startup timed out\n${output}`)),
                        30000,
                    );
                    child.once('message', ({ url }) => {
                        clearTimeout(timer);
                        resolve(url);
                    });
                    child.once('exit', (code) => {
                        clearTimeout(timer);
                        reject(new Error(`Editor exited (${code})\n${output}`));
                    });
                    child.once('error', (error) => {
                        clearTimeout(timer);
                        reject(error);
                    });
                });
                await use(url);
            } finally {
                if (child.connected) {
                    await new Promise((resolve) => {
                        const timer = setTimeout(() => {
                            child.kill('SIGKILL');
                        }, 10000);
                        child.once('exit', () => {
                            clearTimeout(timer);
                            resolve();
                        });
                        child.send('stop', () => {});
                    });
                }
                fs.rmSync(userDir, { recursive: true, force: true });
            }
        },
        { scope: 'worker' },
    ],
    editor: async ({ page, editorURL }, use, testInfo) => {
        const errors = [];
        const external = [];
        page.on('pageerror', (error) => errors.push(error.message));
        page.on('console', (message) => {
            if (
                message.type() === 'error' ||
                /^onedit(?:prepare|save|resize|cancel)\b/.test(message.text())
            )
                errors.push(message.text());
        });
        page.on('dialog', (dialog) => dialog.dismiss());
        await page.route('**/*', (route) => {
            const url = new URL(route.request().url());
            if (url.origin === editorURL || ['data:', 'blob:'].includes(url.protocol))
                return route.continue();
            external.push(url.origin + url.pathname);
            return route.abort('blockedbyclient');
        });
        await page.routeWebSocket('**/*', (socket) => {
            const url = new URL(socket.url());
            if (url.host === new URL(editorURL).host) socket.connectToServer();
            else {
                external.push(url.origin + url.pathname);
                socket.close();
            }
        });
        await page.goto(editorURL);
        await page.waitForFunction(() => typeof RED !== 'undefined' && RED.workspaces.active());
        // Some Node-RED versions prompt for update notifications on a fresh user directory.
        const decline = page.getByRole('button', {
            name: 'No, do not enable notifications',
            exact: true,
        });
        if (await decline.isVisible()) await decline.click();
        await page.evaluate(() => {
            $.fx.off = true;
            return document.fonts.ready;
        });
        await page.addStyleTag({
            content: '.red-ui-notification { visibility: hidden !important; }',
        });
        try {
            await use(page);
        } finally {
            await testInfo.attach('browser-observations', {
                body: JSON.stringify({ errors, external }, null, 2),
                contentType: 'application/json',
            });
            expect(errors, 'browser errors, including caught editor lifecycle errors').toEqual([]);
            expect(external, 'unexpected external browser requests').toEqual([]);
        }
    },
});

module.exports = { test, expect };
