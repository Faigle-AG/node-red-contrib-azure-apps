'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Topic colours from the shared palette: File Storage (Soft Tan) and Directory Operations
// (Warm Amber) for the Azure Files nodes, LLM & AI Models, cloud (Azure Blue) for Foundry.
const EDITORS = [
    { file: 'file-read.html', type: 'azure-file-read', color: '#DEB887' },
    { file: 'file-write.html', type: 'azure-file-write', color: '#DEB887' },
    { file: 'file-transfer.html', type: 'azure-file-transfer', color: '#DEB887' },
    { file: 'directory-action.html', type: 'azure-directory-action', color: '#E6B86A' },
    { file: 'directory-transfer.html', type: 'azure-directory-transfer', color: '#E6B86A' },
    { file: 'directory-watch.html', type: 'azure-directory-watch', color: '#E6B86A' },
    { file: 'foundry-llm.html', type: 'azure-foundry-llm', color: '#90CAF9' },
];

// Evaluates the editor's registration scripts against a minimal RED stub and returns
// the registered definitions by type.
function loadDefinitions(html) {
    const registered = new Map();
    const anything = () =>
        new Proxy(function () {}, { get: () => anything(), apply: () => anything() });
    const RED = {
        nodes: { registerType: (type, definition) => registered.set(type, definition) },
        validators: anything(),
        _: (key) => key,
    };
    const scripts = [...html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g)];
    for (const [, source] of scripts) vm.runInNewContext(source, { RED, $: anything() });
    return registered;
}

describe('azure editors', function () {
    for (const editor of EDITORS) {
        describe(editor.file, function () {
            const html = fs.readFileSync(path.join(__dirname, '../src', editor.file), 'utf8');

            it(`registers ${editor.type} with its topic colour`, function () {
                const definition = loadDefinitions(html).get(editor.type);
                assert.ok(definition, `${editor.type} is registered`);
                assert.equal(definition.color, editor.color);
                assert.equal(definition.category, 'azure');
            });

            it('uses the shared editor.css and .faigle-node-editor wrapper', function () {
                assert.match(
                    html,
                    /href="resources\/@faigle\/node-red-runtime-utils\/editor\.css"/,
                );
                assert.match(html, /class="faigle-node-editor"/);
            });
        });
    }
});

// Every registered palette node and its topic colour from the shared palette. Config editors
// are not on the palette and get no colour.
const PALETTE = {
    'azure-email-read': '#80CBC4', // Email & Notifications (Mint Teal)
    'azure-email-transfer': '#80CBC4',
    'azure-email-write': '#80CBC4',
    'azure-document-intelligence': '#B39DDB', // Document Processing, cloud (Deep Lavender)
    'azure-foundry-llm': '#90CAF9', // LLM & AI Models, cloud (Azure Blue)
    'azure-file-read': '#DEB887', // File Storage (Soft Tan)
    'azure-file-write': '#DEB887',
    'azure-file-transfer': '#DEB887',
    'azure-directory-action': '#E6B86A', // Directory Operations (Warm Amber)
    'azure-directory-transfer': '#E6B86A',
    'azure-directory-watch': '#E6B86A',
    'azure-ai-search-index': '#81D4FA', // Search & Vector DB (Steel Blue)
    'azure-ai-search-query': '#81D4FA',
    'azure-ai-search-sync': '#81D4FA',
};
const CONFIG_TYPES = ['azure-auth-config', 'azure-email-config', 'azure-file-config'];

describe('azure palette', function () {
    // Each manifest entry src/<name>.js has its editor in src/<name>.html.
    const definitions = new Map();
    for (const script of Object.values(require('../package.json')['node-red'].nodes)) {
        const file = path.join(__dirname, '..', script.replace(/\.js$/, '.html'));
        for (const [type, definition] of loadDefinitions(fs.readFileSync(file, 'utf8')))
            definitions.set(type, definition);
    }

    it('registers exactly the palette nodes and the config editors', function () {
        assert.deepEqual(
            [...definitions.keys()].sort(),
            [...Object.keys(PALETTE), ...CONFIG_TYPES].sort(),
        );
    });

    for (const [type, color] of Object.entries(PALETTE)) {
        it(`registers ${type} in the azure category with ${color}`, function () {
            const definition = definitions.get(type);
            assert.ok(definition, `${type} is registered`);
            assert.equal(definition.category, 'azure');
            assert.equal(definition.color, color);
        });
    }

    for (const type of CONFIG_TYPES) {
        it(`registers ${type} as a config editor without a colour`, function () {
            const definition = definitions.get(type);
            assert.ok(definition, `${type} is registered`);
            assert.equal(definition.category, 'config');
            assert.equal(definition.color, undefined);
        });
    }
});

// Security options of the AI Search, Document Intelligence, Foundry and email editors (SEC-AZAI):
// saved defaults, their validators, and a form field for each.
const SECURITY_OPTIONS = {
    'ai-search-index.html': [
        'azure-ai-search-index',
        { allowedHosts: '', allowedHostsOnly: false, maxResponseSize: 16 },
    ],
    'ai-search-query.html': [
        'azure-ai-search-query',
        { allowedHosts: '', allowedHostsOnly: false, maxResponseSize: 100 },
    ],
    'ai-search-sync.html': [
        'azure-ai-search-sync',
        { allowedHosts: '', allowedHostsOnly: false, maxResponseSize: 16 },
    ],
    'document-intelligence.html': [
        'azure-document-intelligence',
        {
            allowedHosts: '',
            allowedHostsOnly: false,
            timeoutMs: 120000,
            analysisTimeoutMs: 600000,
            maxPolls: 600,
            maxResponseSize: 100,
        },
    ],
    'foundry-llm.html': [
        'azure-foundry-llm',
        { allowedHosts: '', allowedHostsOnly: false, maxResponseSize: 16, userItemsOnly: false },
    ],
    'email-config.html': ['azure-email-config', { allowedMailboxes: '' }],
    'email-read.html': ['azure-email-read', { timeoutMs: 120000, maxResponseSize: 100 }],
    'email-transfer.html': ['azure-email-transfer', { timeoutMs: 120000, maxResponseSize: 16 }],
    'email-write.html': ['azure-email-write', { timeoutMs: 120000, maxResponseSize: 16 }],
};

// Values each validator accepts and rejects.
const SECURITY_VALIDATION = {
    allowedHosts: [
        ['', 'search.contoso.com', 'a.example.com, *.b.example.com', 'x.example.com;y.example.com'],
        ['https://a.example.com', 'a.example.com/path', '*.', 'a..b', 'host:443'],
    ],
    maxResponseSize: [
        ['', 0, '0', '0.5', 16, '100'],
        [-1, '-0.1', 'x'],
    ],
    timeoutMs: [
        ['', 0, '0', 1000, '120000'],
        [999, '1.5', -1, 'x'],
    ],
    analysisTimeoutMs: [
        ['', 0, 1000, 600000],
        [999, -1, 'x'],
    ],
    maxPolls: [
        ['', 0, 1, '600'],
        [-1, '1.5', 'x'],
    ],
};

describe('azure editors: security options (SEC-AZAI)', function () {
    for (const [file, [type, options]] of Object.entries(SECURITY_OPTIONS)) {
        describe(type, function () {
            const html = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
            const definition = loadDefinitions(html).get(type);
            const prefix = type === 'azure-email-config' ? 'node-config-input' : 'node-input';

            for (const [name, value] of Object.entries(options)) {
                it(`${name}: saved default ${JSON.stringify(value)} and a form field`, function () {
                    assert.equal(definition.defaults[name].value, value);
                    assert.match(html, new RegExp(`id="${prefix}-${name}"`));
                });

                if (SECURITY_VALIDATION[name]) {
                    it(`${name}: validator`, function () {
                        const [valid, invalid] = SECURITY_VALIDATION[name];
                        const { validate } = definition.defaults[name];
                        for (const v of valid) assert.equal(validate(v), true, `accepts ${v}`);
                        for (const v of invalid) assert.equal(validate(v), false, `rejects ${v}`);
                    });
                }
            }
        });
    }

    it('email-read: Email Count is validated like the runtime (integer 1-1000)', function () {
        const html = fs.readFileSync(path.join(__dirname, '../src/email-read.html'), 'utf8');
        const registered = new Map();
        const RED = {
            nodes: { registerType: (type, definition) => registered.set(type, definition) },
            validators: { typedInput: () => () => true, number: () => () => true },
        };
        // No editor form is open, so the validator reads `this.dynamic`.
        const $ = () => ({ length: 0 });
        for (const [, source] of html.matchAll(
            /<script type="text\/javascript">([\s\S]*?)<\/script>/g,
        ))
            vm.runInNewContext(source, { RED, $ });
        const { validate } = registered.get('azure-email-read').defaults.limit;
        for (const v of ['', 1, '1', 10, ' 25 ', 1000, '1000'])
            assert.equal(validate.call({ dynamic: false }, v), true, `accepts ${v}`);
        for (const v of [0, '0', 1001, '2.5', -1, 'x', '1&$filter=x'])
            assert.equal(validate.call({ dynamic: false }, v), false, `rejects ${v}`);
        assert.equal(validate.call({ dynamic: true }, 'x'), true, 'dynamic mode reads msg.email');
    });

    it('document-intelligence: the editor defaults equal the runtime fallbacks', function () {
        const html = fs.readFileSync(
            path.join(__dirname, '../src/document-intelligence.html'),
            'utf8',
        );
        const { defaults } = loadDefinitions(html).get('azure-document-intelligence');
        const { LIMITS } = require('../src/document-intelligence.js');
        for (const [name, value] of Object.entries(LIMITS)) {
            assert.equal(defaults[name].value, value, name);
        }
    });

    it('the editors warn about runtime endpoints and mailboxes', function () {
        for (const file of [
            'ai-search-index.html',
            'ai-search-query.html',
            'ai-search-sync.html',
            'document-intelligence.html',
            'foundry-llm.html',
            'email-config.html',
        ]) {
            const html = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
            assert.match(html, /class="form-tips"[\s\S]*?Security:/, file);
        }
    });
});
