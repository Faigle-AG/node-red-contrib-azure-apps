'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');
const helper = require('node-red-node-test-helper');
const { util } = require('@node-red/util');
const { FakeShareServiceClient } = require('./helpers/fake-share');
const loadModule = require('./helpers/load-module');

helper.init(require.resolve('node-red'));

// The Azure nodes accept exactly the types their editors offer. T2/T3 evaluate every offered type
// on the paths that are not the plain utils helpers, and on one field per plain path; T4 rejects
// any other type of an active field before anything is evaluated or requested, and leaves inactive
// fields unchecked; T5 pins legacy defaults; T6 pins the payloads of the new literals.

// External capabilities are test-owned facades: `fetch` is bound lexically into each module, and
// `openai` and `@azure/storage-file-share` replace the SDKs in its require. They serve only the
// test whose AsyncLocalStorage owner is active; any other call (before a test, after its unload,
// or a stale continuation of an earlier test) is refused and recorded in `strays`.
const owner = new AsyncLocalStorage();
const strays = [];
function ownerOf(call) {
    const current = owner.getStore();
    if (current && current.active) return current;
    strays.push(call);
    throw new Error(`${call} called outside an active test`);
}

async function fenceFetch(url, init = {}) {
    const current = ownerOf('fetch');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    current.requests.push({ url: String(url), method: init.method || 'GET', body });
    return new Response(JSON.stringify({ value: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
}

const openaiFacade = {
    OpenAI: class {
        constructor(options) {
            ownerOf('OpenAI').sdk.push({ client: options.baseURL });
            this.responses = {
                create: async (body) => {
                    ownerOf('responses.create').sdk.push({ body });
                    return { id: 'resp-29', model: body.model, output_text: 'answer' };
                },
            };
        }
    },
};

const shareSdkFacade = {
    ShareServiceClient: class {
        constructor(url) {
            const current = ownerOf('ShareServiceClient');
            current.sdk.push({ url });
            return current.service;
        }

        static fromConnectionString(connectionString) {
            const current = ownerOf('ShareServiceClient.fromConnectionString');
            current.sdk.push({ connectionString });
            return current.service;
        }
    },
    StorageSharedKeyCredential: class {
        constructor() {
            ownerOf('StorageSharedKeyCredential');
        }
    },
};

const SRC = path.join(__dirname, '../src');
const FACADES = { openai: openaiFacade, '@azure/storage-file-share': shareSdkFacade };
const NODES = Object.fromEntries(
    fs
        .readdirSync(SRC)
        .filter((file) => file.endsWith('.js'))
        .map((file) => [
            file.replace(/\.js$/, ''),
            loadModule(path.join(SRC, file), FACADES, fenceFetch),
        ]),
);

// Test-owned configuration nodes: authentication returns constants, and the share configuration
// hands out the test's in-memory share service, counted and owner-checked.
function fakeAuthConfig(RED) {
    function FakeAuthConfig(config) {
        RED.nodes.createNode(this, config);
        this.authType = config.authType || 'apiKey';
        this.getApiKey = () => 'test-key';
        this.getToken = async () => 'test-token';
        this.getCredential = () => ({ fake: true });
        this.getSasToken = () => 'sv=29';
        this.getConnectionString = () => 'DefaultEndpointsProtocol=https;AccountName=a';
    }
    RED.nodes.registerType('azure-auth-config', FakeAuthConfig);
}
function fakeFileConfig(RED) {
    function FakeFileConfig(config) {
        RED.nodes.createNode(this, config);
        this.getClient = () => {
            const current = ownerOf('getClient');
            current.getClient += 1;
            return current.service;
        };
    }
    RED.nodes.registerType('azure-file-config', FakeFileConfig);
}

// The active test's fixture, and Node-RED's evaluations of typed properties during it.
let fixture = null;
let evaluations = null;
function startFixture() {
    // Turnover retires the previous owner: from now on its late calls are refused.
    if (fixture) fixture.active = false;
    fixture = {
        active: true,
        requests: [],
        sdk: [],
        getClient: 0,
        service: new FakeShareServiceClient(),
    };
    owner.enterWith(fixture);
    return fixture;
}

const SHARE = 'share29';
const ENDPOINT = 'https://search29.example.test';
const AUTH = { id: 'auth', type: 'azure-auth-config', authType: 'apiKey' };
const EMAIL_CONFIG = { id: 'mail', type: 'azure-email-config', auth: 'auth', userId: 'user29' };
const SHARE_CONFIG = [{ id: 'share', type: 'azure-file-config' }];
const EMAIL_NODES = ['azure-email-read', 'azure-email-transfer', 'azure-email-write'];

// Per node: its modules, the configuration nodes it needs, and a valid static configuration.
const onAuth = (module, base) => ({
    modules: [module],
    configs: [AUTH],
    base: { config: 'auth', endpoint: ENDPOINT, ...base },
});
const onMail = (module, base) => ({
    modules: ['email-config', module],
    configs: [AUTH, EMAIL_CONFIG],
    base: { config: 'mail', ...base },
});
const onShare = (module, base) => ({
    modules: [module],
    configs: SHARE_CONFIG,
    base: { config: 'share', shareName: SHARE, ...base },
});
const SETUPS = {
    'azure-ai-search-index': onAuth('ai-search-index', {
        indexName: 'idx',
        operation: 'get',
        timeoutMs: 30000,
        output: 'payload',
        metadataTarget: 'azureSearchIndex',
    }),
    'azure-ai-search-query': onAuth('ai-search-query', {
        indexName: 'idx',
        timeoutMs: 30000,
        output: 'payload',
        metadataTarget: 'azureSearch',
    }),
    'azure-ai-search-sync': onAuth('ai-search-sync', {
        indexName: 'idx',
        documents: 'docs',
        output: 'payload',
        metadataTarget: 'azureSearchSync',
    }),
    'azure-document-intelligence': onAuth('document-intelligence', {
        modelId: 'prebuilt-read',
        output: 'analysis',
    }),
    'azure-foundry-llm': onAuth('foundry-llm', {
        model: 'model29',
        output: 'payload',
        metadataTarget: 'foundry',
    }),
    'azure-email-read': onMail('email-read', { output: 'emails' }),
    'azure-email-transfer': onMail('email-transfer', {
        messageId: 'm29',
        messageIdType: 'str',
        action: 'move',
        target: 'email',
    }),
    'azure-email-write': onMail('email-write', {
        to: 'a@example.test',
        toType: 'str',
        subject: 'Hi',
        subjectType: 'str',
        body: 'Body',
        bodyType: 'str',
        attachments: '',
        target: 'email',
    }),
    'azure-file-read': onShare('file-read', { source: 'a.txt', actionRead: true, target: 'file' }),
    'azure-file-write': onShare('file-write', {
        target: 'out.txt',
        data: 'text',
        dataType: 'str',
        output: 'file',
    }),
    'azure-file-transfer': onShare('file-transfer', {
        source: 'a.txt',
        destination: 'b.txt',
        action: 'copy',
        target: 'file',
    }),
    'azure-directory-action': onShare('directory-action', {
        source: 'dir',
        action: 'list',
        property: 'file',
    }),
    'azure-directory-transfer': onShare('directory-transfer', {
        source: 'dir',
        destination: 'dir2',
        action: 'copy',
        target: 'file',
    }),
};

// Loads one node (n1, wired to `out`) with its configuration nodes. `realFileConfig` loads the
// real azure-file-config (with the SDK facade) in place of the test's share configuration.
async function load(nodeType, node = {}, { configs, realFileConfig = false } = {}) {
    const setup = SETUPS[nodeType];
    const current = startFixture();
    current.service.share(SHARE).addFile('a.txt', 'a');
    current.service.share(SHARE).addDir('dir');
    const modules = [
        fakeAuthConfig,
        realFileConfig ? NODES['file-config'] : fakeFileConfig,
        ...setup.modules.map((name) => NODES[name]),
    ];
    await helper.load(modules, [
        { id: 'f1', type: 'tab' },
        ...(configs || setup.configs),
        { id: 'n1', z: 'f1', type: nodeType, ...setup.base, ...node, wires: [['out']] },
        { id: 'out', z: 'f1', type: 'helper' },
    ]);
    const n1 = helper.getNode('n1');
    for (const scope of ['flow', 'global']) n1.context()[scope].set('p', node.$context);
    evaluations.length = 0;
    return n1;
}

// Loads file-read on the real share configuration with the given service URL.
function loadOnRealShare(authType, serviceUrl, serviceUrlType) {
    return load(
        'azure-file-read',
        {},
        {
            realFileConfig: true,
            configs: [
                { ...AUTH, authType },
                { ...SHARE_CONFIG[0], auth: 'auth', serviceUrl, serviceUrlType },
            ],
        },
    );
}

// Loads the Azure directory watcher, which reads its share and folder at construction: flow and
// global get their value first, from a flow without it, and the watcher is deployed after.
async function loadWatch(node) {
    const current = startFixture();
    current.service.share(SHARE).addDir('dir');
    const before = [
        { id: 'f1', type: 'tab' },
        ...SHARE_CONFIG,
        { id: 'out', z: 'f1', type: 'helper' },
    ];
    await helper.load([fakeFileConfig, NODES['directory-watch']], before);
    for (const scope of ['flow', 'global']) {
        helper.getNode('out').context()[scope].set('p', node.$context);
    }
    await helper.setFlows(
        [
            ...before,
            {
                id: 'n1',
                z: 'f1',
                type: 'azure-directory-watch',
                config: 'share',
                shareName: SHARE,
                source: '',
                pollInterval: 60,
                ...node,
                wires: [['out']],
            },
        ],
        'full',
    );
    return helper.getNode('n1');
}

function run(node, msg = {}) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ timeout: true }), 2000);
        helper.getNode('out').once('input', (out) => {
            clearTimeout(timer);
            resolve({ msg: out });
        });
        node.once('call:error', (call) => {
            clearTimeout(timer);
            resolve({ err: call.args[0] });
        });
        node.receive(msg);
    });
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

// Nothing outside the test's own facades was started.
function assertNothingStarted() {
    assert.deepEqual(fixture.requests, [], 'requests');
    assert.deepEqual(fixture.sdk, [], 'SDK calls');
    assert.equal(fixture.getClient, 0, 'share clients');
    assert.deepEqual(evaluations, [], 'evaluations');
}

// A configured value of each offered type that resolves to `value`, given msg.p, flow and global p
// (set through `$context`) and the environment variable TYPED_29_VALUE.
function representative(type, value) {
    process.env.TYPED_29_VALUE = String(value);
    return (
        {
            msg: [{ $context: undefined }, 'p', { p: value }],
            flow: [{ $context: value }, 'p', {}],
            global: [{ $context: value }, 'p', {}],
            jsonata: [{ $context: undefined }, 'p', { p: value }],
            env: [{ $context: undefined }, 'TYPED_29_VALUE', {}],
        }[type] || [{ $context: undefined }, value, {}]
    );
}

describe('typed inputs: Azure runtimes', function () {
    this.timeout(10000);
    let realEvaluate;

    before(function () {
        realEvaluate = util.evaluateNodeProperty;
        util.evaluateNodeProperty = function (value, type, ...rest) {
            if (evaluations) evaluations.push(type);
            return realEvaluate.call(this, value, type, ...rest);
        };
    });

    after(function () {
        util.evaluateNodeProperty = realEvaluate;
        assert.deepEqual(strays, []);
    });

    beforeEach(function (done) {
        evaluations = [];
        helper.startServer(done);
    });

    afterEach(function (done) {
        delete process.env.TYPED_29_VALUE;
        helper.unload().then(() =>
            helper.stopServer(() => {
                // Only now, after unload: any later call of these nodes is refused.
                if (fixture) fixture.active = false;
                fixture = null;
                evaluations = null;
                done();
            }),
        );
    });

    describe('the facades', function () {
        const CALLS = {
            fetch: () => fenceFetch('https://late.example.test'),
            'responses.create': () =>
                new openaiFacade.OpenAI({ baseURL: 'x' }).responses.create({ model: 'm' }),
            ShareServiceClient: () => new shareSdkFacade.ShareServiceClient('https://late'),
        };

        for (const [name, call] of Object.entries(CALLS)) {
            it(`${name}: refused outside any test`, async function () {
                await owner.run(undefined, () =>
                    assert.rejects(async () => call(), /called outside an active test/),
                );
                assert.ok(strays.length >= 1);
                strays.splice(0);
            });

            it(`${name}: a late call of a finished test is refused, not served by the next`, async function () {
                const earlier = startFixture();
                let late;
                owner.run(earlier, () => {
                    setTimeout(async () => {
                        try {
                            await call();
                        } catch (err) {
                            late = err;
                        }
                    }, 20);
                });
                const current = startFixture();
                await settle(60);
                assert.equal(earlier.active, false);
                assert.match(late.message, /called outside an active test/);
                assert.deepEqual([current.requests, current.sdk], [[], []]);
                assert.deepEqual([earlier.requests, earlier.sdk], [[], []]);
                assert.ok(strays.length >= 1);
                strays.splice(0);
            });
        }

        it('a reload within one test retires the previous owner (the real turnover path)', async function () {
            await load('azure-ai-search-query');
            const first = fixture;
            let scheduledUnder;
            let late;
            setTimeout(() => {
                scheduledUnder = owner.getStore();
                fenceFetch('https://late.example.test').catch((error) => (late = error));
            }, 40);
            await helper.unload();
            await load('azure-ai-search-query');
            const second = fixture;
            await settle(100);
            // The late call ran under the first owner, which the reload retired.
            assert.equal(scheduledUnder, first);
            assert.equal(first.active, false);
            assert.match(late.message, /called outside an active test/);
            assert.deepEqual([first.requests, second.requests], [[], []]);
            assert.deepEqual(strays.splice(0), ['fetch']);
        });

        it('a captured responses.create of a retired owner is refused', async function () {
            const first = startFixture();
            // Constructed while the first owner is active; called later by its own continuation.
            const create = new openaiFacade.OpenAI({ baseURL: 'x' }).responses.create;
            let late;
            owner.run(first, () =>
                setTimeout(() => create({ model: 'm' }).catch((error) => (late = error)), 40),
            );
            const second = startFixture();
            await settle(100);
            assert.equal(first.active, false);
            assert.match(late.message, /called outside an active test/);
            assert.deepEqual([first.sdk.filter((c) => c.body), second.sdk], [[], []]);
            assert.deepEqual(strays.splice(0), ['responses.create']);
        });

        it('the share configuration refuses a client outside an active test', async function () {
            await load('azure-file-read');
            const config = helper.getNode('share');
            fixture.active = false;
            assert.throws(() => config.getClient(), /getClient called outside an active test/);
            assert.deepEqual(strays.splice(0), ['getClient']);
        });
    });

    describe('T3 every offered type works', function () {
        const VALUE = ['msg', 'flow', 'global', 'str', 'jsonata', 'env'];

        // The Search Query options, filter and output: each offered type reaches the request
        // (or the output); [literal type, value, read(body, msg), expected = value].
        const QUERY = {
            searchFields: ['str', 'title', (body) => body.searchFields],
            select: ['str', 'id', (body) => body.select],
            filter: ['str', 'x eq 1', (body) => body.filter],
            semanticConfiguration: ['str', 'sem', (body) => body.semanticConfiguration],
            querySyntax: ['str', 'full', (body) => body.queryType],
            searchMode: ['str', 'all', (body) => body.searchMode],
            top: ['num', 5, (body) => body.top],
            skip: ['num', 3, (body) => body.skip],
            count: ['bool', true, (body) => body.count],
            outputMode: ['str', 'response', (body, msg) => msg.payload, { value: [] }],
            timeoutMs: ['num', 5000],
            enableLogging: ['bool', true],
        };
        for (const [field, [literalType, value, read, expected = value]] of Object.entries(QUERY)) {
            for (const type of [...VALUE.filter((t) => t !== 'str'), literalType]) {
                it(`ai-search-query ${field} of type ${type}`, async function () {
                    const [context, configured, msg] = representative(type, value);
                    const n1 = await load('azure-ai-search-query', {
                        ...context,
                        [field]: configured,
                        [`${field}Type`]: type,
                    });
                    const result = await run(n1, msg);
                    assert.ok(result.msg, result.err && result.err.message);
                    if (read) {
                        assert.deepEqual(read(fixture.requests[0].body, result.msg), expected);
                    }
                    if (type !== literalType || field === 'filter') {
                        assert.ok(evaluations.includes(type), `evaluations: ${evaluations}`);
                    }
                });
            }
        }

        // A plain value path (UG), a validated path (UV), and the mailbox, which is evaluated per
        // input: every offered type resolves to `value`.
        for (const [title, nodeType, value, configure, check] of [
            [
                'ai-search-query query (UG)',
                'azure-ai-search-query',
                'hello',
                (configured, type) => [{ query: configured, queryType: type }],
                () => assert.equal(fixture.requests[0].body.search, 'hello'),
            ],
            [
                'file-read shareName (UV)',
                'azure-file-read',
                SHARE,
                (configured, type) => [{ shareName: configured, shareNameType: type }],
                (result) => assert.equal(String(result.msg.file.data), 'a'),
            ],
            [
                'email-config userId (read by email-read)',
                'azure-email-read',
                'user29',
                (configured, type) => [
                    {},
                    { configs: [AUTH, { ...EMAIL_CONFIG, userId: configured, userIdType: type }] },
                ],
                () => assert.match(fixture.requests[0].url, /\/users\/user29\//),
            ],
        ]) {
            for (const type of VALUE) {
                it(`${title} of type ${type}`, async function () {
                    const [context, configured, msg] = representative(type, value);
                    const [node, options] = configure(configured, type);
                    const result = await run(
                        await load(nodeType, { ...context, ...node }, options),
                        msg,
                    );
                    assert.ok(result.msg, result.err && result.err.message);
                    check(result);
                });
            }
        }

        // An output path (US), on file-read.
        for (const type of ['msg', 'flow', 'global']) {
            it(`file-read target (US) of type ${type}`, async function () {
                const n1 = await load('azure-file-read', { target: 'out', targetType: type });
                const result = await run(n1, {});
                const written = type === 'msg' ? result.msg.out : n1.context()[type].get('out');
                assert.equal(String(written.data), 'a');
            });
        }

        // The service URL (NS): synchronous, on the real share configuration.
        for (const type of ['str', 'env']) {
            it(`file-config serviceUrl of type ${type}`, async function () {
                const [, serviceUrl] = representative(type, 'https://acct.file.core.windows.net');
                const result = await run(await loadOnRealShare('sas', serviceUrl, type), {});
                assert.equal(String(result.msg.file.data), 'a');
                assert.match(
                    fixture.sdk[0].url,
                    /^https:\/\/acct\.file\.core\.windows\.net\/?\?sv=29$/,
                );
            });
        }

        // The watcher's startup reads (share name and folder) and its ignore pattern (RE).
        for (const type of ['flow', 'global', 'str', 'jsonata', 'env']) {
            for (const field of ['shareName', 'source']) {
                it(`directory-watch ${field} of type ${type}`, async function () {
                    const value = field === 'shareName' ? SHARE : 'dir';
                    const [context, configured] = representative(type, value);
                    const n1 = await loadWatch({
                        ...context,
                        [field]: type === 'jsonata' ? `"${value}"` : configured,
                        [`${field}Type`]: type,
                    });
                    await settle(80);
                    assert.equal(
                        field === 'shareName' ? n1.resolvedShareName : n1.resolvedSource,
                        value,
                    );
                });
            }
        }
        it('directory-watch ignoredFiles of type re starts the watcher', async function () {
            const n1 = await loadWatch({ ignoredFiles: '\\.tmp$', ignoredFilesType: 're' });
            await settle(80);
            assert.ok(n1.ignoreRegex instanceof RegExp);
            assert.equal(fixture.getClient, 1);
        });
    });

    describe('T2 the email nodes check the User ID against its offer', function () {
        const CANDIDATES = [
            ...['str', 'num', 'bool', 'json', 'bin', 're', 'date', 'jsonata', 'env'],
            ...['msg', 'flow', 'global', 'node', 'cred', 'foo'],
        ];
        for (const nodeType of EMAIL_NODES) {
            it(`${nodeType} accepts exactly the shared text-value types, and rejects any other before anything starts`, async function () {
                const accepted = [];
                for (const type of CANDIDATES) {
                    await helper.unload();
                    const n1 = await load(
                        nodeType,
                        {},
                        { configs: [AUTH, { ...EMAIL_CONFIG, userIdType: type }] },
                    );
                    const result = await run(n1, {});
                    const message = `User ID type '${type}' is not supported`;
                    if (!(result.err && result.err.message === message)) {
                        accepted.push(type);
                        continue;
                    }
                    assert.equal(result.err.code, 'INVALID_CONFIGURATION', type);
                    assertNothingStarted();
                }
                assert.deepEqual(accepted.sort(), [
                    'env',
                    'flow',
                    'global',
                    'jsonata',
                    'msg',
                    'str',
                ]);
            });
        }
    });

    describe('T4 any other type of an active field fails before anything starts', function () {
        // Per node: each active field and its label (null for an output target).
        const FIELDS = {
            'azure-ai-search-index': {
                metadataTarget: null,
                endpoint: 'Endpoint',
                indexName: 'Index name',
                output: null,
            },
            'azure-ai-search-query': {
                metadataTarget: null,
                endpoint: 'Endpoint',
                indexName: 'Index name',
                query: 'Query',
                additionalParameters: 'Additional parameters',
                searchFields: 'Search fields',
                select: 'Select',
                filter: 'Filter',
                semanticConfiguration: 'Semantic configuration',
                querySyntax: 'Query type',
                searchMode: 'Search mode',
                outputMode: 'Value',
                top: 'Top',
                skip: 'Skip',
                timeoutMs: 'Timeout',
                count: 'Total count',
                enableLogging: 'Logging',
                output: null,
            },
            'azure-ai-search-sync': {
                metadataTarget: null,
                endpoint: 'Endpoint',
                indexName: 'Index name',
                documents: 'Documents',
                output: null,
            },
            'azure-document-intelligence': {
                endpoint: 'Endpoint',
                modelId: 'Model',
                documentData: 'Document data',
                output: null,
            },
            'azure-foundry-llm': {
                metadataTarget: null,
                endpoint: 'Endpoint',
                model: 'Model',
                input: 'Input',
                output: null,
            },
            'azure-email-read': { output: null },
            'azure-email-transfer': { messageId: 'Message ID', target: null },
            'azure-email-write': { to: 'To', subject: 'Subject', body: 'Body', target: null },
            'azure-file-read': { shareName: 'Share name', source: 'Source', target: null },
            'azure-file-write': {
                shareName: 'Share name',
                target: 'Target',
                data: 'Data',
                output: null,
            },
            'azure-file-transfer': {
                target: null,
                shareName: 'Share name',
                source: 'Source',
                destination: 'Destination',
            },
            'azure-directory-action': { shareName: 'Share name', source: 'Source', property: null },
            'azure-directory-transfer': {
                target: null,
                shareName: 'Share name',
                source: 'Source',
                destination: 'Destination',
            },
        };

        for (const [nodeType, fields] of Object.entries(FIELDS)) {
            for (const [field, label] of Object.entries(fields)) {
                for (const type of label ? ['foo'] : ['str', 'foo']) {
                    it(`${nodeType} ${field} of type ${type}`, async function () {
                        const n1 = await load(nodeType, { [`${field}Type`]: type });
                        const result = await run(n1, { payload: 'x' });
                        if (label) {
                            assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                            assert.equal(
                                result.err.message,
                                `${label} type '${type}' is not supported`,
                            );
                        } else {
                            assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                            const targetLabel =
                                field === 'metadataTarget'
                                    ? 'Metadata target'
                                    : nodeType === 'azure-file-write'
                                      ? 'Output target'
                                      : 'Target';
                            assert.equal(
                                result.err.message,
                                `${targetLabel} must be a msg, flow or global property`,
                            );
                        }
                        assertNothingStarted();
                    });
                }
            }
        }

        // Fields that are active only in some configurations, in one where they are.
        for (const [title, nodeType, node, message, msg = {}] of [
            [
                'azure-ai-search-index definition of type foo when it creates or updates',
                'azure-ai-search-index',
                { operation: 'createOrUpdate', definitionType: 'foo' },
                "Index definition type 'foo' is not supported",
            ],
            [
                'azure-foundry-llm instructions of type foo when set',
                'azure-foundry-llm',
                { instructions: 'Be brief', instructionsType: 'foo' },
                "Instructions type 'foo' is not supported",
                { payload: 'hi' },
            ],
            [
                'azure-email-write attachments of type foo when set',
                'azure-email-write',
                { attachments: 'a', attachmentsType: 'foo' },
                "Attachments type 'foo' is not supported",
            ],
            [
                "azure-file-transfer ' delete ' (untrimmed) still reads, so checks, the destination",
                'azure-file-transfer',
                { action: ' delete ', destinationType: 'foo' },
                "Destination type 'foo' is not supported",
            ],
            [
                'azure-directory-action: a blank source of a create is required, so checked',
                'azure-directory-action',
                { action: 'create', source: '', sourceType: 'foo' },
                "Source type 'foo' is not supported",
            ],
            [
                "foundry outputType ' msg ' (untrimmed) fails before the SDK call",
                'azure-foundry-llm',
                { outputType: ' msg ' },
                'Target must be a msg, flow or global property',
                { payload: 'hi' },
            ],
        ]) {
            it(title, async function () {
                const result = await run(await load(nodeType, node), msg);
                assert.equal(result.err.message, message);
                assertNothingStarted();
            });
        }

        it('file-config serviceUrl of type foo', async function () {
            const result = await run(await loadOnRealShare('sas', 'x', 'foo'), {});
            assert.equal(result.err.code, 'INVALID_CONFIGURATION');
            assert.equal(result.err.message, "Service URL type 'foo' is not supported");
            assert.deepEqual(fixture.sdk, []);
        });

        for (const [field, value, message] of [
            ['shareName', SHARE, "Share name type 'foo' is not supported"],
            ['source', 'dir', "Source type 'foo' is not supported"],
            ['target', 'file', 'Target must be a msg, flow or global property'],
            ['ignoredFiles', '\\.tmp$', "Ignored files type 'foo' is not supported"],
        ]) {
            it(`azure-directory-watch ${field} of type foo: no watcher starts`, async function () {
                const n1 = await loadWatch({ [field]: value, [`${field}Type`]: 'foo' });
                const errors = [];
                n1.on('call:error', (call) => errors.push(call.args[0]));
                await settle(80);
                assert.deepEqual(
                    errors.map((e) => e.message),
                    [message],
                );
                assert.equal(fixture.getClient, 0);
                assert.deepEqual(evaluations, []);
                assert.equal(n1.resolvedShareName, undefined);
            });
        }
    });

    describe('T4 inactive fields are not checked', function () {
        // Each of these still reaches its external boundary.
        for (const [title, nodeType, node, msg = {}] of [
            [
                'index definition for a get',
                'azure-ai-search-index',
                { operation: 'get', definitionType: 'foo' },
            ],
            [
                'blank foundry instructions',
                'azure-foundry-llm',
                { instructions: '', instructionsType: 'foo' },
                { payload: 'hi' },
            ],
            [
                'blank email attachments',
                'azure-email-write',
                { attachments: '', attachmentsType: 'foo' },
            ],
            [
                'dynamic email statics',
                'azure-email-write',
                {
                    dynamic: true,
                    toType: 'foo',
                    subjectType: 'foo',
                    bodyType: 'foo',
                    attachmentsType: 'foo',
                },
                { email: { to: 'a@example.test', subject: 's', body: 'b' } },
            ],
            [
                'dynamic email message ID',
                'azure-email-transfer',
                { dynamic: true, messageIdType: 'foo' },
                { email: { messageId: 'm', action: 'move', destinationId: 'archive' } },
            ],
            [
                'dynamic document statics',
                'azure-document-intelligence',
                { dynamic: true, modelIdType: 'foo', documentDataType: 'foo' },
                { document: { modelId: 'prebuilt-read', data: 'https://example.test/a.pdf' } },
            ],
            [
                'dynamic file-read source',
                'azure-file-read',
                { dynamic: true, sourceType: 'foo' },
                { file: { action: 'read', path: 'a.txt' } },
            ],
            [
                'dynamic file-write statics',
                'azure-file-write',
                { dynamic: true, targetType: 'foo', dataType: 'foo' },
                { file: { action: 'write', path: 'd.txt', data: 'x' } },
            ],
            [
                'dynamic file-transfer paths',
                'azure-file-transfer',
                { dynamic: true, sourceType: 'foo', destinationType: 'foo' },
                { file: { action: 'copy', source: 'a.txt', destination: 'c.txt' } },
            ],
            [
                'a DELETE never reads the destination',
                'azure-file-transfer',
                { action: 'DELETE', destinationType: 'foo' },
            ],
            [
                'dynamic directory-action source',
                'azure-directory-action',
                { dynamic: true, sourceType: 'foo' },
                { file: { action: 'list', path: 'dir' } },
            ],
            [
                'a blank source of a list (the share root)',
                'azure-directory-action',
                { source: '', sourceType: 'foo' },
            ],
            [
                'dynamic directory-transfer paths',
                'azure-directory-transfer',
                { dynamic: true, sourceType: 'foo', destinationType: 'foo' },
                { file: { action: 'copy', source: 'dir', destination: 'dir3' } },
            ],
        ]) {
            it(title, async function () {
                const result = await run(await load(nodeType, node), msg);
                assert.ok(
                    !result.err || !/type '.*' is not supported/.test(result.err.message),
                    result.err && result.err.message,
                );
                assert.ok(
                    fixture.requests.length + fixture.sdk.length + fixture.getClient > 0,
                    `reached the boundary (${result.err && result.err.message})`,
                );
            });
        }

        it('a blank source of a create with an offered type keeps DIRECTORY_PATH_MISSING', async function () {
            const n1 = await load('azure-directory-action', { action: 'create', source: '' });
            const result = await run(n1, {});
            assert.equal(result.err.code, 'DIRECTORY_PATH_MISSING');
        });

        it('a connection string carries its endpoint, so the serviceUrl type is not checked', async function () {
            const result = await run(await loadOnRealShare('connectionString', '', 'foo'), {});
            assert.equal(String(result.msg.file.data), 'a');
            assert.ok(fixture.sdk[0].connectionString);
        });

        for (const [title, node] of [
            ['a blank watch folder (the share root)', { source: '', sourceType: 'foo' }],
            ['a blank ignore pattern', { ignoredFiles: '', ignoredFilesType: 'str' }],
        ]) {
            it(`azure-directory-watch: ${title}`, async function () {
                await loadWatch(node);
                await settle(80);
                assert.equal(fixture.getClient, 1);
            });
        }
    });

    describe('T5 legacy defaults', function () {
        const answer = (result) => assert.equal(result.msg.payload, 'answer');
        for (const [title, nodeType, node, msg, check] of [
            [
                'foundry outputType absent writes msg.payload',
                'azure-foundry-llm',
                { outputType: undefined },
                { payload: 'hi' },
                answer,
            ],
            [
                'foundry outputType blank writes msg.payload',
                'azure-foundry-llm',
                { outputType: '' },
                { payload: 'hi' },
                answer,
            ],
            [
                'email-read without an output type writes msg.<output>',
                'azure-email-read',
                { output: 'emails', outputType: undefined },
                {},
                (result) => assert.equal(result.msg.emails.action, 'read'),
            ],
            [
                'directory-action without a property lists without result writes',
                'azure-directory-action',
                { property: undefined, propertyType: undefined },
                {},
                (result) => {
                    assert.equal(result.msg.file, undefined);
                    assert.equal(fixture.getClient, 1);
                },
            ],
            [
                'directory-action without a property type writes the selected msg.file',
                'azure-directory-action',
                { property: 'file', propertyType: undefined },
                {},
                (result) => {
                    assert.equal(result.msg.file.path, 'dir');
                    assert.equal(result.msg.file.success, true);
                },
            ],
            [
                'search query without top and skip leaves both out',
                'azure-ai-search-query',
                { top: '', skip: '' },
                { payload: 'x' },
                () => {
                    assert.equal('top' in fixture.requests[0].body, false);
                    assert.equal('skip' in fixture.requests[0].body, false);
                },
            ],
        ]) {
            it(title, async function () {
                check(await run(await load(nodeType, node), msg));
            });
        }
    });

    describe('T6 the new literals', function () {
        for (const [title, nodeType, node, check] of [
            [
                'P3: file-write data of type bin writes its bytes',
                'azure-file-write',
                { data: '[104,105]', dataType: 'bin' },
                () => assert.equal(String(fixture.service.share(SHARE).readFile('out.txt')), 'hi'),
            ],
            [
                'P4: email-write attachments of type json are sent',
                'azure-email-write',
                { attachments: '[{"name":"a.txt","content":"aGk="}]', attachmentsType: 'json' },
                () => assert.equal(fixture.requests[0].body.message.attachments[0].name, 'a.txt'),
            ],
            [
                'D5: an attachments evaluation error is still swallowed',
                'azure-email-write',
                { attachments: '$$$(', attachmentsType: 'jsonata' },
                () => assert.equal(fixture.requests[0].body.message.attachments, undefined),
            ],
            [
                'P5: email-write to of type json sends the recipients',
                'azure-email-write',
                { to: '[{"address":"a@example.test","name":"A"}]', toType: 'json' },
                () =>
                    assert.deepEqual(fixture.requests[0].body.message.toRecipients, [
                        { emailAddress: { address: 'a@example.test', name: 'A' } },
                    ]),
            ],
            [
                'P7: foundry input of type json reaches the Responses call',
                'azure-foundry-llm',
                { input: '[{"role":"user","content":"hi"}]', inputType: 'json' },
                () =>
                    assert.deepEqual(fixture.sdk.find((c) => c.body).body.input, [
                        { role: 'user', content: 'hi' },
                    ]),
            ],
        ]) {
            it(title, async function () {
                const result = await run(await load(nodeType, node), {});
                assert.ok(result.msg, result.err && result.err.message);
                check();
            });
        }
    });
});
