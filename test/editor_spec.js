'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { EDITOR_FILES, loadEditor, savedDefaults } = require('./helpers/editor');
const safety = require('../src/lib/storage-safety');
const manifest = require('../package.json');

const editors = new Map(EDITOR_FILES.map((file) => [file, loadEditor(file)]));

// Every palette node and its topic colour from the shared palette. Config editors are not on the
// palette and get no colour.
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

describe('azure editors: registration and structure', function () {
    // Each manifest entry src/<name>.js has its editor in src/<name>.html.
    const definitions = new Map(
        Object.values(manifest['node-red'].nodes).flatMap((script) => [
            ...editors.get(path.basename(script).replace(/\.js$/, '.html')).definitions,
        ]),
    );

    it('registers exactly the palette nodes and the config editors', function () {
        assert.deepEqual(
            [...definitions.keys()].sort(),
            [...Object.keys(PALETTE), ...CONFIG_TYPES].sort(),
        );
    });

    it('puts the palette nodes in the azure category with their topic colour', function () {
        for (const [type, color] of Object.entries(PALETTE)) {
            assert.equal(definitions.get(type).category, 'azure', type);
            assert.equal(definitions.get(type).color, color, type);
        }
    });

    it('registers the config editors without a colour', function () {
        for (const type of CONFIG_TYPES) {
            assert.equal(definitions.get(type).category, 'config', type);
            assert.equal(definitions.get(type).color, undefined, type);
        }
    });

    for (const [file, { html }] of editors) {
        it(`${file}: script, shared editor.css, template and help in order`, function () {
            const script = html.indexOf('<script type="text/javascript">');
            const css = html.indexOf('<link');
            const template = html.indexOf('<script type="text/html"');
            const help = html.indexOf('<script type="text/markdown"');
            assert.ok(script >= 0 && script < css && css < template && template < help);
            assert.match(html, /href="resources\/@faigle\/node-red-runtime-utils\/editor\.css"/);
            assert.match(html, /class="faigle-node-editor"/);
            assert.match(html, /<fieldset[^>]*class="[^"]*\bnode-red-fieldset\b[^"]*"/);
            assert.match(
                html,
                /<!-- @formatter:off -->\s*<!-- prettier-ignore -->\s*<script type="text\/markdown"/,
            );
        });
    }
});

// Editor layout (2026-11-05): each dialog keeps its pre-fix fields exactly; every option added by
// the security fixes sits in one collapsed Advanced section at the bottom, which opens by itself
// when one of them differs from its default, and the main dialog carries no warning rows.
// Per option: saved default, a value that differs from it, optionally values its validator
// accepts and rejects, and `checkbox` for options without an icon label.
const HOSTS = {
    value: '',
    changed: 'a.example.com',
    valid: [
        '',
        'search.contoso.com',
        'a.example.com, *.b.example.com',
        'x.example.com;y.example.com',
    ],
    invalid: ['https://a.example.com', 'a.example.com/path', '*.', 'a..b', 'host:443'],
};
const HOSTS_ONLY = { value: false, changed: true, checkbox: true };
const MIB = (value) => ({
    value,
    changed: '1',
    valid: ['', 0, '0', '0.5', 16, '100'],
    invalid: [-1, '-0.1', 'x'],
});
const REQUEST_MS = {
    value: 120000,
    changed: '0',
    valid: ['', 0, '0', 1000, '120000'],
    invalid: [999, '1.5', -1, 'x'],
};
const BASE_DIRECTORY = {
    value: '',
    changed: 'in',
    valid: ['', ' in ', 'in/sub', '\\in\\sub'],
    invalid: ['..', 'a/../b', 'a/./b', 'a?b', 'a:b', 'a*b', 'a\u0001b'],
};
const COUNT = (value) => ({
    value,
    changed: '0',
    valid: ['', '0', '7', 64, ' 8 '],
    invalid: ['-1', '1.5', 'x', '1e3'],
});

// file: [node type, main dialog fields in order, Advanced options]
const AI_EMAIL_ADVANCED = {
    'ai-search-index.html': [
        'azure-ai-search-index',
        [
            'name',
            'config',
            'endpoint',
            'endpointType',
            'indexName',
            'indexNameType',
            'operation',
            'definition',
            'definitionType',
            'allowIndexDowntime',
            'timeoutMs',
            'enableLogging',
            'output',
            'outputType',
            'metadataTarget',
            'metadataTargetType',
        ],
        { allowedHosts: HOSTS, allowedHostsOnly: HOSTS_ONLY, maxResponseSize: MIB(16) },
    ],
    'ai-search-query.html': [
        'azure-ai-search-query',
        [
            'name',
            'config',
            'endpoint',
            'endpointType',
            'indexName',
            'indexNameType',
            'query',
            'queryType',
            'querySyntax',
            'querySyntaxType',
            'searchMode',
            'searchModeType',
            'searchFields',
            'searchFieldsType',
            'select',
            'selectType',
            'filter',
            'filterType',
            'top',
            'topType',
            'skip',
            'skipType',
            'count',
            'countType',
            'semanticConfiguration',
            'semanticConfigurationType',
            'additionalParameters',
            'additionalParametersType',
            'timeoutMs',
            'timeoutMsType',
            'enableLogging',
            'enableLoggingType',
            'outputMode',
            'outputModeType',
            'output',
            'outputType',
            'metadataTarget',
            'metadataTargetType',
        ],
        { allowedHosts: HOSTS, allowedHostsOnly: HOSTS_ONLY, maxResponseSize: MIB(100) },
    ],
    'ai-search-sync.html': [
        'azure-ai-search-sync',
        [
            'name',
            'config',
            'endpoint',
            'endpointType',
            'indexName',
            'indexNameType',
            'documents',
            'documentsType',
            'action',
            'batchSize',
            'failOnDocumentError',
            'timeoutMs',
            'enableLogging',
            'outputMode',
            'output',
            'outputType',
            'metadataTarget',
            'metadataTargetType',
        ],
        { allowedHosts: HOSTS, allowedHostsOnly: HOSTS_ONLY, maxResponseSize: MIB(16) },
    ],
    'document-intelligence.html': [
        'azure-document-intelligence',
        [
            'name',
            'dynamic',
            'config',
            'endpoint',
            'endpointType',
            'modelId',
            'modelIdType',
            'documentData',
            'documentDataType',
            'inputType',
            'outputContentFormat',
            'pages',
            'locale',
            'stringIndexType',
            'features',
            'queryFields',
            'outputOptions',
            'output',
            'outputType',
        ],
        {
            allowedHosts: HOSTS,
            allowedHostsOnly: HOSTS_ONLY,
            timeoutMs: REQUEST_MS,
            analysisTimeoutMs: {
                value: 600000,
                changed: '0',
                valid: ['', 0, 1000, 600000],
                invalid: [999, -1, 'x'],
            },
            maxPolls: {
                value: 600,
                changed: '0',
                valid: ['', 0, 1, '600'],
                invalid: [-1, '1.5', 'x'],
            },
            maxResponseSize: MIB(100),
        },
    ],
    'foundry-llm.html': [
        'azure-foundry-llm',
        [
            'name',
            'config',
            'endpoint',
            'endpointType',
            'model',
            'modelType',
            'instructions',
            'instructionsType',
            'input',
            'inputType',
            'maxOutputTokens',
            'temperature',
            'maxRetries',
            'timeoutMs',
            'outputMode',
            'output',
            'outputType',
            'metadataTarget',
            'metadataTargetType',
            'includeRawResponse',
            'enableLogging',
        ],
        {
            allowedHosts: HOSTS,
            allowedHostsOnly: HOSTS_ONLY,
            maxResponseSize: MIB(16),
            userItemsOnly: { value: false, changed: true, checkbox: true },
        },
    ],
    'email-config.html': [
        'azure-email-config',
        ['name', 'auth', 'userId', 'userIdType'],
        { allowedMailboxes: { value: '', changed: 'a@contoso.com' } },
    ],
    'email-read.html': [
        'azure-email-read',
        [
            'name',
            'dynamic',
            'config',
            'folderId',
            'loadFolders',
            'folderName',
            'limit',
            'downloadAttachments',
            'output',
            'outputType',
        ],
        { timeoutMs: REQUEST_MS, maxResponseSize: MIB(100) },
    ],
    'email-transfer.html': [
        'azure-email-transfer',
        [
            'name',
            'dynamic',
            'config',
            'messageId',
            'messageIdType',
            'destinationId',
            'loadFolders',
            'destinationName',
            'target',
            'targetType',
        ],
        { timeoutMs: REQUEST_MS, maxResponseSize: MIB(16) },
    ],
    'email-write.html': [
        'azure-email-write',
        [
            'name',
            'dynamic',
            'config',
            'to',
            'toType',
            'subject',
            'subjectType',
            'body',
            'bodyType',
            'attachments',
            'attachmentsType',
            'target',
            'targetType',
        ],
        { timeoutMs: REQUEST_MS, maxResponseSize: MIB(16) },
    ],
};

const STORAGE_ADVANCED = {
    'auth-config.html': [
        'azure-auth-config',
        ['name', 'authType', 'apiKey', 'accountName', 'accountKey', 'connectionString', 'sasToken'],
        {
            credentialType: { value: 'default', changed: 'managedIdentity' },
            managedIdentityClientId: { value: '', changed: 'id-1' },
        },
    ],
    'file-config.html': [
        'azure-file-config',
        ['name', 'auth', 'serviceUrl', 'serviceUrlType'],
        { timeoutMs: COUNT(safety.DEFAULTS.timeoutMs) },
    ],
    'file-read.html': [
        'azure-file-read',
        [
            'name',
            'config',
            'shareName',
            'shareNameType',
            'dynamic',
            'actionRead',
            'actionExists',
            'actionStat',
            'source',
            'sourceType',
            'target',
            'targetType',
        ],
        {
            baseDirectory: BASE_DIRECTORY,
            maxFileSize: {
                value: safety.DEFAULTS.maxFileSize,
                changed: '5',
                valid: ['', '0', '100', '0.5', 2],
                invalid: ['-1', 'x', '1e3'],
            },
        },
    ],
    'file-write.html': [
        'azure-file-write',
        [
            'name',
            'config',
            'shareName',
            'shareNameType',
            'dynamic',
            'action',
            'target',
            'targetType',
            'data',
            'dataType',
            'createDir',
            'output',
            'outputType',
        ],
        { baseDirectory: BASE_DIRECTORY },
    ],
    'file-transfer.html': [
        'azure-file-transfer',
        [
            'name',
            'config',
            'shareName',
            'shareNameType',
            'dynamic',
            'action',
            'source',
            'sourceType',
            'destination',
            'destinationType',
            'createDir',
            'target',
            'targetType',
        ],
        { baseDirectory: BASE_DIRECTORY },
    ],
    'directory-action.html': [
        'azure-directory-action',
        [
            'name',
            'config',
            'shareName',
            'shareNameType',
            'dynamic',
            'action',
            'source',
            'sourceType',
            'recursive',
            'property',
            'propertyType',
        ],
        {
            baseDirectory: BASE_DIRECTORY,
            maxItems: COUNT(safety.DEFAULTS.maxListItems),
            maxDepth: COUNT(safety.DEFAULTS.maxDepth),
        },
    ],
    'directory-transfer.html': [
        'azure-directory-transfer',
        [
            'name',
            'config',
            'shareName',
            'shareNameType',
            'dynamic',
            'action',
            'source',
            'sourceType',
            'destination',
            'destinationType',
            'recursive',
            'target',
            'targetType',
        ],
        { baseDirectory: BASE_DIRECTORY, maxDepth: COUNT(safety.DEFAULTS.maxDepth) },
    ],
    'directory-watch.html': [
        'azure-directory-watch',
        [
            'name',
            'config',
            'shareName',
            'shareNameType',
            'source',
            'sourceType',
            'watchAdd',
            'watchChange',
            'watchDelete',
            'filterFiles',
            'filterDirs',
            'ignoredFiles',
            'ignoredFilesType',
            'depth',
            'pollInterval',
            'awaitWriteFinish',
            'stabilityThreshold',
            'ignoreInitial',
            'target',
            'targetType',
        ],
        { maxItems: COUNT(safety.DEFAULTS.maxWatchItems) },
    ],
};

// Splits an editor template into the main dialog and the Advanced container.
function layout(html, prefix) {
    const start = html.indexOf('data-template-name=');
    const template = html.slice(start, html.indexOf('</script>', start));
    const begin = template.indexOf(`<div id="${prefix}advanced" style="display: none">`);
    assert.notEqual(begin, -1, 'collapsed Advanced container');
    // The container holds only form rows, so its end is the first </div> closing depth 0.
    let depth = 0;
    let end = begin;
    const tags = /<div\b|<\/div>/g;
    tags.lastIndex = begin;
    for (let match; (match = tags.exec(template));) {
        depth += match[0] === '</div>' ? -1 : 1;
        if (depth === 0) {
            end = match.index;
            break;
        }
    }
    const ids = (text) =>
        Array.from(text.matchAll(/id="node-(?:config-)?input-([A-Za-z0-9_]+)"/g), (m) => m[1]);
    const main = template.slice(0, begin) + template.slice(end);
    return {
        main,
        mainFields: ids(main),
        advancedFields: ids(template.slice(begin, end)),
        toggle: template.slice(0, begin),
        after: template.slice(end + '</div>'.length),
    };
}

function advancedSuite(table) {
    for (const [file, [type, mainFields, options]] of Object.entries(table)) {
        describe(type, function () {
            const editor = editors.get(file);
            const { html } = editor;
            const { defaults } = editor.definitions.get(type);
            const prefix = type.endsWith('-config') ? 'node-config-' : 'node-';

            it('keeps operation/output fields in the main dialog and security options in collapsed Advanced', function () {
                const parts = layout(html, prefix);
                assert.deepEqual(parts.mainFields, mainFields);
                assert.deepEqual(parts.advancedFields, Object.keys(options));
                assert.match(
                    parts.toggle,
                    new RegExp(`<a href="#" id="${prefix}advanced-toggle">`),
                );
                assert.doesNotMatch(
                    parts.main,
                    /Warning|form-tips|Security:|<legend>(Security|Limits)<\/legend>/,
                    'no warning rows or security fieldsets in the main dialog',
                );
                assert.match(
                    parts.after,
                    /^\s*<\/fieldset>\s*<\/div>\s*$/,
                    'Advanced is the last fieldset',
                );
                const help = html.slice(html.indexOf('data-help-name='));
                assert.equal(
                    help.match(/^### Advanced$/gm)?.length,
                    1,
                    'one Advanced help section',
                );
                const advancedHelp = help.slice(help.indexOf('### Advanced'));
                for (const [name, { checkbox }] of Object.entries(options)) {
                    if (checkbox) continue;
                    const label = html.match(
                        new RegExp(
                            `for="${prefix}input-${name}"[^>]*>\\s*<i[^>]*></i>\\s*([^<]+?)\\s*</label>`,
                        ),
                    )[1];
                    assert.ok(advancedHelp.includes(`**${label}**`), `${name} help`);
                }
            });

            it('gives the new options their saved defaults and validators', function () {
                for (const [name, { value, valid = [], invalid = [] }] of Object.entries(options)) {
                    assert.equal(defaults[name].value, value, `${name} default`);
                    for (const v of valid)
                        assert.equal(defaults[name].validate(v), true, `${name} accepts ${v}`);
                    for (const v of invalid)
                        assert.equal(defaults[name].validate(v), false, `${name} rejects ${v}`);
                }
            });

            it('opens Advanced by itself only when an option differs from its default', function () {
                // The open state oneditprepare gives the Advanced container (its last toggle()).
                const advancedOpen = (values) => {
                    const opened = editor.prepare(type, values).toggle[`#${prefix}advanced`] || [];
                    assert.ok(opened.length > 0, 'oneditprepare sets the Advanced state');
                    return opened[opened.length - 1][0];
                };
                const saved = savedDefaults(editor.definitions.get(type));
                const legacy = { ...saved };
                for (const name of Object.keys(options)) delete legacy[name];
                assert.equal(advancedOpen(saved), false, 'defaults');
                assert.equal(advancedOpen(legacy), false, 'node saved before the options');
                const asText = Object.fromEntries(
                    Object.entries(options).map(([name, { value }]) => [name, String(value)]),
                );
                assert.equal(advancedOpen({ ...saved, ...asText }), false, 'saved as text');
                for (const [name, { changed }] of Object.entries(options)) {
                    assert.equal(advancedOpen({ ...saved, [name]: changed }), true, name);
                }
            });
        });
    }
}

describe('azure editors: security options (SEC-AZAI)', function () {
    advancedSuite(AI_EMAIL_ADVANCED);

    it('email-read: Email Count is validated like the runtime (integer 1-1000)', function () {
        const { validate } = editors.get('email-read.html').definitions.get('azure-email-read')
            .defaults.limit;
        // No editor form is open, so the validator reads `this.dynamic`.
        for (const v of ['', 1, '1', 10, ' 25 ', 1000, '1000'])
            assert.equal(validate.call({ dynamic: false }, v), true, `accepts ${v}`);
        for (const v of [0, '0', 1001, '2.5', -1, 'x', '1&$filter=x'])
            assert.equal(validate.call({ dynamic: false }, v), false, `rejects ${v}`);
        assert.equal(validate.call({ dynamic: true }, 'x'), true, 'dynamic mode reads msg.email');
    });

    it('document-intelligence: the editor defaults equal the runtime fallbacks', function () {
        const { defaults } = editors
            .get('document-intelligence.html')
            .definitions.get('azure-document-intelligence');
        const { LIMITS } = require('../src/document-intelligence.js');
        for (const [name, value] of Object.entries(LIMITS)) {
            assert.equal(defaults[name].value, value, name);
        }
    });
});

describe('azure editors: storage options (SEC-AZST)', function () {
    advancedSuite(STORAGE_ADVANCED);

    it('the storage editor defaults are the documented runtime defaults', function () {
        assert.deepEqual(safety.DEFAULTS, {
            timeoutMs: 300000,
            maxFileSize: 16,
            maxWatchItems: 10000,
            maxListItems: 100000,
            maxDepth: 64,
        });
    });

    it('SEC-AZST-07 auth-config offers exactly the runtime credential types, default first', function () {
        const { html } = editors.get('auth-config.html');
        const select = html.slice(html.indexOf('id="node-config-input-credentialType"'));
        const offered = [
            ...select.slice(0, select.indexOf('</select>')).matchAll(/value="([^"]+)"/g),
        ].map((m) => m[1]);
        assert.deepEqual(offered, require('../src/auth-config.js').CREDENTIAL_TYPES);
    });
});
