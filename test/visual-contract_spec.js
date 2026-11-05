'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');
const visual = path.join(__dirname, 'visual');

describe('visual test coverage contract', function () {
    it('has exactly one Playwright suite for every registered worker/config node', function () {
        const types = Object.values(manifest['node-red'].nodes).flatMap((file) => {
            const html = fs.readFileSync(path.join(root, file.replace(/\.js$/, '.html')), 'utf8');
            return Array.from(
                html.matchAll(/RED\.nodes\.registerType\(['"]([^'"]+)/g),
                (match) => match[1],
            );
        });
        assert.ok(types.length > 0);
        const specs = fs
            .readdirSync(visual)
            .filter((file) => file.endsWith('.spec.js'))
            .sort();
        assert.deepEqual(specs, types.map((type) => `${type}.spec.js`).sort());
        for (const type of types) {
            const source = fs.readFileSync(path.join(visual, `${type}.spec.js`), 'utf8');
            assert.equal(source.match(/defineNodeSuite\(\s*(['"])(.*?)\1/)?.[2], type);
            assert.match(source, /\(title, run\) => test\(title, run\)/);
        }
    });

    it('refuses an existing user directory without changing its files', function () {
        this.timeout(20000);
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'node-red-visual-preserve-'));
        try {
            fs.writeFileSync(path.join(directory, 'keep.txt'), 'must not change');
            const result = spawnSync(
                process.execPath,
                [path.join(visual, 'server.js'), directory],
                { timeout: 15000, encoding: 'utf8' },
            );
            assert.ifError(result.error);
            assert.notEqual(result.status, 0);
            assert.match(result.stderr, /requires an empty node-red-visual-/);
            assert.deepEqual(fs.readdirSync(directory), ['keep.txt']);
            assert.equal(
                fs.readFileSync(path.join(directory, 'keep.txt'), 'utf8'),
                'must not change',
            );
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    it('keeps generated artifacts and the report under test/', function () {
        this.timeout(10000);
        const config = require('./visual/playwright.config');
        assert.equal(config.outputDir, path.join(__dirname, 'results', 'visual'));
        const html = config.reporter.find((reporter) => reporter[0] === 'html');
        assert.ok(html, 'HTML reporter must be configured');
        assert.equal(html[1].outputFolder, path.join(__dirname, 'report'));
        assert.equal(config.testDir, visual);
        assert.equal(manifest.scripts['test:visual:report'], 'playwright show-report test/report');
    });

    it('ignores generated output in Git, lint and formatting', function () {
        const eslint = fs.readFileSync(path.join(root, 'eslint.config.mjs'), 'utf8');
        for (const directory of ['test/report', 'test/results']) {
            for (const [file, pattern] of [
                ['.gitignore', `/${directory}/`],
                ['.prettierignore', `${directory}/`],
            ]) {
                const lines = fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/);
                assert.ok(lines.includes(pattern), `${file} must ignore ${directory}`);
            }
            assert.match(eslint, new RegExp(String.raw`['"]${directory}/\*\*['"]`));
        }
    });

    it('pins the browser framework and keeps visual runs separate from runtime tests', function () {
        assert.match(manifest.devDependencies['@playwright/test'], /^\d+\.\d+\.\d+$/);
        assert.match(
            manifest.scripts['test:visual'],
            /playwright test --config test\/visual\/playwright.config\.js/,
        );
        assert.ok(!manifest.scripts.test.includes('playwright'));
        assert.ok(manifest.scripts['test:visual:update'].includes('--update-snapshots=all'));
        assert.match(
            fs.readFileSync(path.join(visual, 'playwright.config.js'), 'utf8'),
            /updateSnapshots:\s*['"]none['"]/,
        );
        for (const file of [
            'editor.js',
            'fixtures.js',
            'node-suite.js',
            'playwright.config.js',
            'server.js',
            'README.md',
        ]) {
            assert.ok(
                fs.existsSync(path.join(visual, file)),
                `missing package-local helper ${file}`,
            );
        }
    });
});
