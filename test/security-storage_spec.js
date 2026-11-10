'use strict';

const assert = require('assert/strict');
const path = require('path');
const util = require('util');
const fs = require('fs');
const helper = require('node-red-node-test-helper');
const shareSdk = require('@azure/storage-file-share');
const catchNode = require('@node-red/nodes/core/common/25-catch.js');
const loadModule = require('./helpers/load-module');
const { loadEditor } = require('./helpers/editor');
const {
    FakeShareServiceClient,
    fakeConfigNode,
    FAKE_SAS_SIGNATURE,
    FAKE_BEARER_TOKEN,
} = require('./helpers/fake-share');
const { trigger, collect, delay } = require('./helpers/harness');
const safety = require('../src/lib/storage-safety');

helper.init(require.resolve('node-red'));

// Security audit of the Azure Files slice (auth-config, file-config and the six storage nodes).
// Threat model: msg and remote data are untrusted, the flow author is trusted. "[fixed]" tests
// pin the fix of a finding; "[guard]" tests pin properties that were already secure at the audit.
//
// Two fixtures, neither of which leaves the process: the in-memory fake share
// (helpers/fake-share.js) behind a stub azure-file-config, and the REAL auth-config, file-config
// and @azure/storage-file-share SDK with only the SDK's transport (fakeFilesService below) and
// DefaultAzureCredential replaced.

const SRC = path.join(__dirname, '../src');
const NODES = {
    'azure-file-read': require('../src/file-read.js'),
    'azure-file-write': require('../src/file-write.js'),
    'azure-file-transfer': require('../src/file-transfer.js'),
    'azure-directory-action': require('../src/directory-action.js'),
    'azure-directory-transfer': require('../src/directory-transfer.js'),
    'azure-directory-watch': require('../src/directory-watch.js'),
};
// Security fixtures explicitly request results so they continue inspecting returned data.
const RESULT_TARGETS = {
    'azure-file-read': { target: 'file', targetType: 'msg' },
    'azure-file-write': { output: 'file', outputType: 'msg' },
    'azure-file-transfer': { target: 'file', targetType: 'msg' },
    'azure-directory-action': { property: 'file', propertyType: 'msg' },
    'azure-directory-transfer': { target: 'file', targetType: 'msg' },
    'azure-directory-watch': { target: 'file', targetType: 'msg' },
};
const SERVICE_URL = 'https://secacct.file.example.test';
const ATTACKER = 'https://attacker.example.test';
const BEARER = 'sec-azst-bearer-token-0001';
const SAS_SIG = 'SECAZSTSIGNATURE0001';
const SAS = `sv=2024-11-04&ss=f&srt=sco&sp=rwdl&se=2099-01-01T00:00:00Z&sig=${SAS_SIG}`;
const ACCOUNT_KEY_RAW = 'sec-azst-account-key-material-0001';
const ACCOUNT_KEY = Buffer.from(ACCOUNT_KEY_RAW).toString('base64');
const GIB = 1024 ** 3;

const STAT_A = { type: 'azure-file-read', source: 'a.txt', actionStat: true };
const WATCH = { type: 'azure-directory-watch', pollInterval: 60000, awaitWriteFinish: false };

// Every msg path field of the five msg-driven nodes, as [type, path => msg.file].
const MSG_PATHS = [
    ['azure-file-read', (p) => ({ action: 'read', path: p })],
    ['azure-file-write', (p) => ({ action: 'write', path: p, data: 'x' })],
    ['azure-file-transfer', (p) => ({ action: 'copy', source: 'in/report.txt', destination: p })],
    ['azure-file-transfer', (p) => ({ action: 'move', source: 'in/report.txt', destination: p })],
    ['azure-file-transfer', (p) => ({ action: 'delete', source: p })],
    ['azure-directory-action', (p) => ({ action: 'delete', path: p, recursive: true })],
    ['azure-directory-action', (p) => ({ action: 'create', path: p })],
    [
        'azure-directory-transfer',
        (p) => ({ action: 'copy', source: 'in/sub', destination: p, recursive: true }),
    ],
    ['azure-directory-transfer', (p) => ({ action: 'move', source: 'in/sub', destination: p })],
    ['azure-directory-transfer', (p) => ({ action: 'move', source: p, destination: 'in/moved' })],
];

// "azure-file-transfer move msg.file.destination"
function msgPathLabel(type, fileFor) {
    const file = fileFor('\0');
    return `${type} ${file.action} msg.file.${Object.keys(file).find((k) => file[k] === '\0')}`;
}

// The Azure Files REST service as the SDK's transport sees it: a flat share whose `files` (name to
// contents) all sit in the root directory. `deny` answers every request with 403
// AuthenticationFailed; `stall` holds every request until its abort signal fires. Each request is
// recorded with its URL, lower-cased headers and decoded share-relative path.
function fakeFilesService() {
    const service = {
        requests: [],
        files: new Map([['a.txt', 'hello']]),
        deny: false,
        stall: false,
    };
    const xml = { 'content-type': 'application/xml' };

    function listing() {
        const entries = [...service.files]
            .map(
                ([name, data]) =>
                    `<File><Name>${name}</Name><Properties>` +
                    `<Content-Length>${data.length}</Content-Length></Properties></File>`,
            )
            .join('');
        return (
            '<?xml version="1.0" encoding="utf-8"?>' +
            `<EnumerationResults ServiceEndpoint="${SERVICE_URL}/" ShareName="share" ` +
            `DirectoryPath=""><Entries>${entries}</Entries><NextMarker /></EnumerationResults>`
        );
    }

    service.httpClient = {
        async sendRequest(request) {
            const url = new URL(request.url);
            const segments = url.pathname.split('/').slice(1).map(decodeURIComponent);
            const itemPath = segments.slice(1).join('/');
            service.requests.push({
                method: request.method,
                url: request.url,
                share: segments[0],
                path: itemPath,
                headers: request.headers.toJson(),
            });
            const reply = (status, headers = {}, bodyAsText) => ({
                request,
                status,
                headers: { toJson: () => headers },
                bodyAsText,
            });

            if (service.stall) {
                return new Promise((resolve, reject) => {
                    const signal = request.abortSignal;
                    const abort = () => {
                        const err = new Error('The operation was aborted.');
                        err.name = 'AbortError';
                        reject(err);
                    };
                    if (signal && signal.aborted) abort();
                    else if (signal) signal.addEventListener('abort', abort, { once: true });
                });
            }

            if (service.deny) {
                return reply(403, { ...xml, 'x-ms-error-code': 'AuthenticationFailed' });
            }
            if (url.searchParams.get('comp') === 'list') return reply(200, xml, listing());
            if (request.method === 'HEAD' && service.files.has(itemPath)) {
                return reply(200, {
                    'content-length': String(service.files.get(itemPath).length),
                    etag: '"0x1"',
                    'last-modified': 'Thu, 01 Jan 1970 00:00:00 GMT',
                    'x-ms-type': 'File',
                    'x-ms-file-attributes': 'Archive',
                });
            }
            return reply(404, { 'x-ms-error-code': 'ResourceNotFound' });
        },
    };
    return service;
}

// The real auth-config and file-config, with the real SDK on the fake transport and a constant
// Entra token. `sdkLog` records each ShareServiceClient created and each token scope requested.
function realConfigModules(service, sdkLog) {
    const withFakeTransport = (options) => ({
        ...options,
        httpClient: service.httpClient,
        retryOptions: { maxTries: 1 },
    });
    class ShareServiceClient extends shareSdk.ShareServiceClient {
        constructor(url, credential, options) {
            super(url, credential, withFakeTransport(options));
            sdkLog.clients.push({ url, credential });
        }

        static fromConnectionString(connectionString, options) {
            const client = shareSdk.ShareServiceClient.fromConnectionString(
                connectionString,
                withFakeTransport(options),
            );
            sdkLog.clients.push({ url: client.url, credential: 'connection string' });
            return client;
        }
    }
    class DefaultAzureCredential {
        async getToken(scope) {
            sdkLog.scopes.push(...[].concat(scope));
            return { token: BEARER, expiresOnTimestamp: Date.now() + 3600000 };
        }
    }
    return [
        loadModule(path.join(SRC, 'auth-config.js'), {
            '@azure/identity': { DefaultAzureCredential },
        }),
        loadModule(path.join(SRC, 'file-config.js'), {
            '@azure/storage-file-share': {
                ShareServiceClient,
                StorageSharedKeyCredential: shareSdk.StorageSharedKeyCredential,
            },
        }),
    ];
}

// True when the JSON or the full inspection of `value` contains one of `secrets`.
function leaks(value, secrets) {
    const text = JSON.stringify(value) + util.inspect(value, { depth: null });
    return secrets.some((secret) => text.includes(secret));
}

// A require-override object for loadModule() that records every module id and overrides none.
function requireSpy(ids) {
    return new Proxy(
        {},
        {
            getOwnPropertyDescriptor(target, id) {
                ids.push(id);
                return undefined;
            },
        },
    );
}

describe('azure-apps storage security (SEC-AZST)', function () {
    this.timeout(5000);

    let service; // fake transport of the real SDK
    let sdkLog;
    let fakes; // fake share service, holding `share`
    let share;

    beforeEach(function (done) {
        service = fakeFilesService();
        sdkLog = { clients: [], scopes: [] };
        fakes = new FakeShareServiceClient();
        share = fakes.share('share');
        share.addFile('in/report.txt', 'report', {
            contentType: 'text/plain',
            metadata: { owner: 'flow' },
        });
        share.addFile('secret.txt', 'secret');
        helper.startServer(done);
    });

    afterEach(function (done) {
        delete process.env.SEC_AZST_PATH;
        helper.unload();
        helper.stopServer(done);
    });

    const n1 = (worker) => ({
        id: 'n1',
        z: 'f1',
        config: 'cfg',
        shareName: 'share',
        shareNameType: 'str',
        wires: [['out']],
        ...RESULT_TARGETS[worker.type],
        ...worker,
    });

    // n1 (wired to `out`) on the fake share behind a stub azure-file-config that reports
    // `timeoutMs` as its request timeout when given.
    function loadFake(worker, { shareService = fakes, timeoutMs } = {}) {
        return helper.load(
            [fakeConfigNode(shareService, { timeoutMs }), NODES[worker.type]],
            [
                { id: 'f1', type: 'tab' },
                { id: 'cfg', type: 'azure-file-config' },
                n1(worker),
                { id: 'out', z: 'f1', type: 'helper' },
            ],
        );
    }

    // n1 (wired to `out`) with the real config nodes, plus a Catch node wired to `caught`.
    function loadReal({ authType, accountName, credentials = {}, worker, ...fileConfig }) {
        return helper.load(
            [...realConfigModules(service, sdkLog), NODES[worker.type], catchNode],
            [
                { id: 'f1', type: 'tab' },
                { id: 'auth', type: 'azure-auth-config', authType, accountName },
                {
                    id: 'cfg',
                    type: 'azure-file-config',
                    auth: 'auth',
                    serviceUrl: SERVICE_URL,
                    serviceUrlType: 'str',
                    ...fileConfig,
                },
                n1(worker),
                { id: 'out', z: 'f1', type: 'helper' },
                { id: 'c1', z: 'f1', type: 'catch', wires: [['caught']] },
                { id: 'caught', z: 'f1', type: 'helper' },
            ],
            { auth: credentials },
        );
    }

    function errorLogs(id) {
        return helper
            .log()
            .args.map((args) => args[0])
            .filter((entry) => entry.id === id && entry.level === helper.log().ERROR);
    }

    const methods = (name) => share.calls.filter((call) => call.method === name);

    describe('SSRF and credential routing', function () {
        it('SEC-AZST-09 [guard] msg cannot redirect the endpoint, share or credential of a storage request', async function () {
            await loadReal({
                authType: 'entra',
                worker: { type: 'azure-file-read', dynamic: true },
            });
            const overrides = {
                serviceUrl: ATTACKER,
                endpoint: ATTACKER,
                url: ATTACKER,
                share: 'other',
                shareName: 'other',
                account: 'attacker',
                accountName: 'attacker',
                authType: 'sas',
                sasToken: 'sig=ATTACKER',
                config: 'other-config',
            };

            const { msg } = await trigger(helper, 'n1', 'out', {
                ...overrides,
                file: { ...overrides, action: 'stat', path: 'a.txt' },
            });

            assert.equal(msg.file.stats.size, 5);
            assert.deepEqual(
                sdkLog.clients.map((c) => c.url),
                [SERVICE_URL],
            );
            assert.ok(service.requests.length > 0);
            for (const request of service.requests) {
                assert.equal(new URL(request.url).origin, SERVICE_URL);
                assert.equal(request.share, 'share');
                assert.ok(!request.url.includes('ATTACKER'), request.url);
                assert.equal(request.headers.authorization, `Bearer ${BEARER}`);
            }
            assert.ok(sdkLog.scopes.length > 0);
            for (const scope of sdkLog.scopes)
                assert.match(scope, /^https:\/\/storage\.azure\.com\//);
        });

        const connectionString = (value) => ({
            authType: 'connectionString',
            credentials: { connectionString: value },
        });
        for (const [id, label, config, code = 'INVALID_SERVICE_URL'] of [
            [
                'SEC-AZST-04 [fixed]',
                'a connection string with DefaultEndpointsProtocol=http',
                connectionString(
                    `DefaultEndpointsProtocol=http;AccountName=secacct;AccountKey=${ACCOUNT_KEY};EndpointSuffix=example.test`,
                ),
            ],
            [
                'SEC-AZST-04 [fixed]',
                'a connection string with an http FileEndpoint and an account key',
                connectionString(
                    `DefaultEndpointsProtocol=https;AccountName=secacct;AccountKey=${ACCOUNT_KEY};FileEndpoint=http://secacct.file.example.test`,
                ),
            ],
            [
                'SEC-AZST-04 [fixed]',
                'a connection string with an http FileEndpoint and a SAS',
                connectionString(
                    `FileEndpoint=http://secacct.file.example.test;SharedAccessSignature=${SAS}`,
                ),
            ],
            [
                'SEC-AZST-07 [fixed]',
                'a service URL with a SAS in the query string',
                { authType: 'entra', serviceUrl: `${SERVICE_URL}/?${SAS}` },
            ],
            [
                'SEC-AZST-07 [fixed]',
                'a service URL with any query string',
                { authType: 'entra', serviceUrl: `${SERVICE_URL}?comp=list` },
            ],
            [
                'SEC-AZST-07 [fixed]',
                'a service URL with user info',
                { authType: 'entra', serviceUrl: 'https://user:secret@secacct.file.example.test' },
            ],
            [
                'SEC-AZST-10 [guard]',
                'a service URL of type msg',
                { authType: 'entra', serviceUrl: 'endpoint', serviceUrlType: 'msg' },
                'INVALID_CONFIGURATION',
            ],
            [
                'SEC-AZST-10 [guard]',
                'an http:// service URL',
                { authType: 'entra', serviceUrl: 'http://secacct.file.example.test' },
            ],
        ]) {
            it(`${id} file-config rejects ${label} before any client, token or request`, async function () {
                await loadReal({ worker: STAT_A, ...config });

                const { err } = await trigger(helper, 'n1', 'out', { endpoint: ATTACKER });

                assert.equal(err.code, code);
                for (const secret of [ACCOUNT_KEY, SAS_SIG, 'secret'])
                    assert.ok(!err.message.includes(secret), err.message);
                assert.deepEqual(sdkLog.clients, []);
                assert.deepEqual(sdkLog.scopes, []);
                assert.deepEqual(service.requests, []);
            });
        }

        it('SEC-AZST-04 [fixed] an https connection string still works', async function () {
            await loadReal({
                ...connectionString(
                    `DefaultEndpointsProtocol=https;AccountName=secacct;AccountKey=${ACCOUNT_KEY};FileEndpoint=${SERVICE_URL}`,
                ),
                worker: STAT_A,
            });

            const { msg } = await trigger(helper, 'n1', 'out', {});

            assert.equal(msg.file.stats.size, 5);
            assert.ok(service.requests.length > 0);
            assert.ok(service.requests.every((r) => new URL(r.url).origin === SERVICE_URL));
        });
    });

    describe('path traversal', function () {
        const BAD_PATHS = [
            // dot segments (SEC-AZST-11)
            '../secret.txt',
            'in/../../secret.txt',
            '..\\..\\secret.txt',
            'in/./x.txt',
            ' .. ',
            // characters Azure Files does not allow in names (SEC-AZST-03)
            ...['?', '"', ':', '|', '<', '>', '*', '\u0001', '\u001f', '\u007f'].map(
                (character) => `out/a${character}b`,
            ),
        ];

        for (const [type, fileFor] of MSG_PATHS) {
            it(`SEC-AZST-03 [fixed] SEC-AZST-11 [guard] ${msgPathLabel(type, fileFor)}: dot segments and characters Azure Files does not allow are rejected before any storage call`, async function () {
                await loadFake({ type, dynamic: true });

                for (const bad of BAD_PATHS) {
                    const { err } = await trigger(helper, 'n1', 'out', { file: fileFor(bad) });
                    assert.equal(err.code, 'INVALID_PATH', JSON.stringify(bad));
                }
                assert.deepEqual(share.calls, []);
            });
        }

        // The SDK's rename() splits its destination at '?' and sends the rest as the query.
        for (const [type, source] of [
            ['azure-file-transfer', 'a.txt'],
            ['azure-directory-transfer', 'in'],
        ]) {
            it(`SEC-AZST-03 [fixed] ${type}: a move destination cannot add query parameters to the rename request (real SDK)`, async function () {
                await loadReal({ authType: 'entra', worker: { type, dynamic: true } });

                const { err } = await trigger(helper, 'n1', 'out', {
                    file: { action: 'move', source, destination: 'b?sec-azst-injected=1' },
                });

                assert.equal(err.code, 'INVALID_PATH');
                assert.deepEqual(service.requests, []);
            });
        }

        it('SEC-AZST-03 [fixed] directory-watch rejects such a source path at startup', async function () {
            await loadFake({ ...WATCH, source: 'in?comp=list' });
            await delay(50);

            assert.deepEqual(
                errorLogs('n1').map((entry) => entry.msg.code),
                ['INVALID_PATH'],
            );
            assert.deepEqual(share.calls, []);
        });

        // '?' is refused before any request (SEC-AZST-03); '#', '&', '=' and '%' stay literal.
        it('SEC-AZST-12 [guard] encoded dot segments and URL metacharacters in a msg path stay literal inside the share', async function () {
            await loadReal({
                authType: 'sas',
                credentials: { sasToken: SAS },
                worker: { type: 'azure-file-read', dynamic: true },
            });
            const { err } = await trigger(helper, 'n1', 'out', {
                file: { action: 'stat', path: 'x#frag?y=1&comp=list' },
            });
            assert.equal(err.code, 'INVALID_PATH');
            assert.deepEqual(service.requests, []);

            const literals = [
                '%2e%2e/%2E%2E/other/secret.txt',
                '.%2e/x.txt',
                'a/..%2f..%2fother',
                'x#frag&y=1&comp=list',
            ];

            for (const literal of literals) {
                const { msg } = await trigger(helper, 'n1', 'out', {
                    file: { action: 'stat', path: literal },
                });
                assert.equal(msg.file.stats, null, literal);
            }

            assert.deepEqual(
                service.requests.map((r) => [r.share, r.path]),
                literals.map((literal) => ['share', literal]),
            );
            for (const request of service.requests) {
                const url = new URL(request.url);
                assert.equal(url.origin, SERVICE_URL);
                assert.deepEqual([...url.searchParams.keys()].sort(), [
                    'se',
                    'sig',
                    'sp',
                    'srt',
                    'ss',
                    'sv',
                ]);
            }
        });

        it('SEC-AZST-13 [guard] msg data cannot escape a path prefix the flow author set in a JSONata source', async function () {
            await loadFake({
                type: 'azure-file-read',
                source: '"in/" & name',
                sourceType: 'jsonata',
                actionRead: true,
            });

            for (const name of ['../secret.txt', '..\\secret.txt', 'x/../../secret.txt']) {
                const { err } = await trigger(helper, 'n1', 'out', { name });
                assert.equal(err.code, 'INVALID_PATH', name);
            }
            assert.deepEqual(share.calls, []);

            const { msg } = await trigger(helper, 'n1', 'out', { name: 'report.txt' });
            assert.equal(msg.file.path, 'in/report.txt');
        });

        it('SEC-AZST-14 [guard] a dynamic recursive delete cannot target the share root', async function () {
            await loadFake({ type: 'azure-directory-action', dynamic: true });

            for (const root of ['', '/', '\\', '  ', '//\\', undefined, null]) {
                const { err } = await trigger(helper, 'n1', 'out', {
                    file: { action: 'delete', path: root, recursive: true },
                });
                assert.equal(err.code, 'DIRECTORY_PATH_MISSING', String(root));
            }
            assert.deepEqual(share.calls, []);
            assert.equal(share.readFile('secret.txt'), 'secret');
        });

        it('SEC-AZST-15 [guard] dynamic mode uses msg paths literally; msg cannot choose a typed-input type', async function () {
            process.env.SEC_AZST_PATH = 'secret.txt';
            await loadFake({ type: 'azure-file-read', dynamic: true });

            const { err } = await trigger(helper, 'n1', 'out', {
                file: {
                    action: 'read',
                    path: 'SEC_AZST_PATH',
                    pathType: 'env',
                    sourceType: 'env',
                    type: 'env',
                },
            });
            assert.equal(err.code, 'FILE_NOT_FOUND');

            const { err: objectErr } = await trigger(helper, 'n1', 'out', {
                file: { action: 'read', path: { value: 'SEC_AZST_PATH', type: 'env' } },
            });
            assert.equal(objectErr.code, 'INVALID_PATH');

            assert.deepEqual([...new Set(share.calls.map((call) => call.path))], ['SEC_AZST_PATH']);
            assert.deepEqual(fakes.requestedShares, ['share']);
        });
    });

    describe('authorization and secret handling', function () {
        const STORAGE_MODULES = [
            'auth-config',
            'file-config',
            'file-read',
            'file-write',
            'file-transfer',
            'directory-action',
            'directory-transfer',
            'directory-watch',
        ];

        // Registers the slice's modules with every require, registerType and httpAdmin/httpNode
        // access recorded.
        async function auditRegistration() {
            const audit = { required: [], surfaces: [], registrations: [] };
            const modules = STORAGE_MODULES.map((name) => {
                const register = loadModule(
                    path.join(SRC, `${name}.js`),
                    requireSpy(audit.required),
                );
                return function (RED) {
                    const nodes = Object.create(RED.nodes, {
                        registerType: {
                            value: (type, constructor, options) => {
                                audit.registrations.push({ type, options });
                                return RED.nodes.registerType(type, constructor, options);
                            },
                        },
                    });
                    const surface = (key) => ({
                        get() {
                            audit.surfaces.push(`${name}: ${key}`);
                            return RED[key];
                        },
                    });
                    return register(
                        Object.create(RED, {
                            nodes: { value: nodes },
                            httpAdmin: surface('httpAdmin'),
                            httpNode: surface('httpNode'),
                        }),
                    );
                };
            });
            await helper.load(modules, [{ id: 'f1', type: 'tab' }]);
            return audit;
        }

        // The shared helper module added by the fixes requires nothing at all.
        it('SEC-AZST-16 [guard] the storage modules use no local filesystem, process or raw network API', async function () {
            const { required, registrations } = await auditRegistration();

            assert.equal(registrations.length, STORAGE_MODULES.length);
            assert.deepEqual([...new Set(required)].sort(), [
                './lib/output',
                './lib/storage-safety',
                '@azure/identity',
                '@azure/storage-file-share',
                '@faigle/node-red-runtime-utils',
                'path',
            ]);
            const libRequired = [];
            loadModule(path.join(SRC, 'lib/storage-safety.js'), requireSpy(libRequired));
            loadModule(path.join(SRC, 'lib/output.js'), requireSpy(libRequired));
            assert.deepEqual(libRequired, []);
            assert.doesNotMatch(
                fs.readFileSync(path.join(SRC, 'lib/output.js'), 'utf8'),
                /\brequire\s*\(|\bimport\s*(?:\(|.*?\bfrom\b)|\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(/,
            );
        });

        it('SEC-AZST-17 [guard] no admin or HTTP-in endpoint is registered, and every secret is a password credential', async function () {
            const { surfaces, registrations } = await auditRegistration();
            const secrets = ['apiKey', 'accountKey', 'connectionString', 'sasToken'];

            assert.deepEqual(surfaces, []);
            const auth = registrations.find((r) => r.type === 'azure-auth-config');
            assert.deepEqual(
                auth.options.credentials,
                Object.fromEntries(secrets.map((key) => [key, { type: 'password' }])),
            );

            // The editor keeps the same secrets out of `defaults` (and so out of exported flows).
            const editors = new Map([
                ...loadEditor('auth-config.html').definitions,
                ...loadEditor('file-config.html').definitions,
            ]);
            const authEditor = editors.get('azure-auth-config');
            for (const key of secrets) {
                assert.equal(Object.hasOwn(authEditor.defaults, key), false, key);
                assert.equal(authEditor.credentials[key].type, 'password', key);
            }
            assert.equal(editors.get('azure-file-config').credentials, undefined);
        });

        for (const [label, worker, setup, expected] of [
            ['a rejected request (403)', STAT_A, (s) => (s.deny = true), { statusCode: 403 }],
            [
                'a missing file (an error with an SDK cause)',
                { type: 'azure-file-read', source: 'missing.txt', actionRead: true },
                () => {},
                { code: 'FILE_NOT_FOUND' },
            ],
        ]) {
            it(`SEC-AZST-18 [guard] the SAS signature appears in no error, status or Catch message for ${label}`, async function () {
                await loadReal({ authType: 'sas', credentials: { sasToken: SAS }, worker });
                setup(service);
                const caught = new Promise((resolve) =>
                    helper.getNode('caught').once('input', resolve),
                );

                const result = await trigger(helper, 'n1', 'out', {});
                const caughtMsg = await caught;

                for (const [key, value] of Object.entries(expected)) {
                    assert.equal(result.err[key], value, key);
                }
                assert.ok(service.requests.length > 0);
                assert.ok(service.requests.every((r) => r.url.includes(SAS_SIG)));
                const exposed = [
                    result.err.message,
                    result.err.stack,
                    util.inspect(result.err, { depth: null }),
                    JSON.stringify(result.statuses),
                    JSON.stringify(caughtMsg.error),
                    util.inspect(caughtMsg.error, { depth: null }),
                ];
                for (const text of exposed) assert.ok(!String(text).includes(SAS_SIG), text);
            });
        }

        it('SEC-AZST-19 [guard] the account key is never transmitted or emitted; requests carry only a SharedKey signature', async function () {
            await loadReal({
                authType: 'accountKey',
                accountName: 'secacct',
                credentials: { accountKey: ACCOUNT_KEY },
                worker: STAT_A,
            });

            const { msg } = await trigger(helper, 'n1', 'out', {});

            assert.equal(msg.file.stats.size, 5);
            assert.ok(service.requests.length > 0);
            for (const request of service.requests) {
                assert.match(request.headers.authorization, /^SharedKey secacct:/);
                const wire = JSON.stringify(request);
                assert.ok(!wire.includes(ACCOUNT_KEY) && !wire.includes(ACCOUNT_KEY_RAW), wire);
            }
            const emitted = JSON.stringify(msg);
            assert.ok(!emitted.includes(ACCOUNT_KEY) && !emitted.includes(ACCOUNT_KEY_RAW));
        });
    });

    describe('resource exhaustion', function () {
        it('SEC-AZST-20 [guard] a file copy moves data in ranges of at most 4 MiB, never as one buffer', async function () {
            const content = Buffer.alloc(9 * 1024 * 1024, 7);
            share.addFile('in/big.bin', content);
            await loadFake({
                type: 'azure-file-transfer',
                action: 'copy',
                source: 'in/big.bin',
                destination: 'out/big.bin',
            });

            await trigger(helper, 'n1', 'out', {});

            assert.equal(methods('downloadToBuffer').length, 3);
            assert.equal(methods('uploadRange').length, 3);
            assert.ok(share.files.get('out/big.bin').data.equals(content));
        });

        it('SEC-AZST-21 [guard] directory-watch lists no directory below the configured depth', async function () {
            share.addFile('w/top.txt', 't');
            share.addFile('w/l1/l2/l3/deep.txt', 'd');
            await loadFake({ ...WATCH, source: 'w', depth: 1, filterDirs: true });

            const messages = await collect(helper, 'out', 200);

            const listed = methods('listFilesAndDirectories').map((call) => call.path);
            assert.deepEqual(listed.sort(), ['w', 'w/l1']);
            assert.deepEqual(messages.map((m) => m.file.path).sort(), [
                'w/l1',
                'w/l1/l2',
                'w/top.txt',
            ]);
        });

        it('SEC-AZST-22 [guard] a directory copy or move into its own subtree is refused before any storage call', async function () {
            share.addFile('in/a.txt', 'a');
            await loadFake({ type: 'azure-directory-transfer', dynamic: true });

            for (const action of ['copy', 'move']) {
                const { err } = await trigger(helper, 'n1', 'out', {
                    file: { action, source: 'in', destination: 'in/sub/copy', recursive: true },
                });
                assert.equal(err.code, 'INVALID_DESTINATION', action);
            }
            assert.deepEqual(share.calls, []);
        });
    });

    // Regression tests for the fixes of SEC-AZST-01, 02 and 05 to 08 (03 and 04 sit with the
    // guards above), on the fake share unless the fix depends on the real SDK pipeline.
    describe('fixes', function () {
        describe('SEC-AZST-01 stats are an allowlisted copy of the properties', function () {
            const FAKE_SECRETS = [FAKE_SAS_SIGNATURE, FAKE_BEARER_TOKEN];

            it('SEC-AZST-01 [fixed] real SDK: file-read stat output carries no Entra bearer token', async function () {
                await loadReal({ authType: 'entra', worker: STAT_A });

                const { msg } = await trigger(helper, 'n1', 'out', {});

                assert.equal(msg.file.stats.size, 5);
                assert.ok(
                    service.requests.some((r) => r.headers.authorization === `Bearer ${BEARER}`),
                );
                assert.ok(!leaks(msg.file, [BEARER]), 'msg.file carries the token');
            });

            it('SEC-AZST-01 [fixed] real SDK: directory-watch events carry no SAS signature', async function () {
                await loadReal({
                    authType: 'sas',
                    credentials: { sasToken: SAS },
                    worker: { ...WATCH, source: '' },
                });

                const messages = await collect(helper, 'out', 300);

                assert.deepEqual(
                    messages.map((m) => m.file.path),
                    ['a.txt'],
                );
                assert.ok(service.requests.every((r) => r.url.includes(SAS_SIG)));
                assert.ok(!leaks(messages[0].file, [SAS_SIG]), 'msg.file carries the SAS');
            });

            it('SEC-AZST-01 [fixed] file-read stats keep the file properties and drop the SDK response', async function () {
                // The fake share returns an enumerable SDK response with credentials, as the SDK does.
                const properties = await share.rootDirectoryClient
                    .getDirectoryClient('in')
                    .getFileClient('report.txt')
                    .getProperties();
                assert.ok(Object.keys(properties).includes('_response'));
                assert.ok(leaks(properties, FAKE_SECRETS), 'the fixture carries credentials');
                await loadFake({
                    type: 'azure-file-read',
                    source: 'in/report.txt',
                    actionStat: true,
                });

                const { msg } = await trigger(helper, 'n1', 'out', {});

                const { stats } = msg.file;
                assert.equal(stats._response, undefined);
                assert.equal(stats.size, 6);
                assert.equal(stats.contentLength, 6);
                assert.equal(stats.contentType, 'text/plain');
                assert.deepEqual(stats.metadata, { owner: 'flow' });
                assert.ok(stats.mtime instanceof Date);
                assert.ok(!leaks(msg, FAKE_SECRETS), 'msg carries the fake credentials');
            });

            it('SEC-AZST-01 [fixed] directory-watch stats keep the properties and drop the SDK response, also after a stability re-check', async function () {
                share.addDir('in/sub');
                await loadFake({
                    ...WATCH,
                    source: 'in',
                    filterDirs: true,
                    awaitWriteFinish: true,
                    stabilityThreshold: 50,
                });

                const messages = await collect(helper, 'out', 400);

                assert.deepEqual(messages.map((m) => m.file.path).sort(), [
                    'in/report.txt',
                    'in/sub',
                ]);
                for (const msg of messages) {
                    assert.equal(msg.file.stats._response, undefined);
                    assert.ok(msg.file.stats.etag);
                    assert.ok(!leaks(msg, FAKE_SECRETS), 'msg carries the fake credentials');
                }
                const file = messages.find((m) => m.file.path === 'in/report.txt');
                assert.equal(file.file.stats.contentType, 'text/plain');
            });

            it('SEC-AZST-01 [fixed] the allowlist excludes the response object, the request and the copy source URL', function () {
                const stats = safety.pickStats({
                    contentLength: 1,
                    metadata: { a: '1' },
                    _response: { request: { headers: { authorization: 'Bearer x' } } },
                    copySource: 'https://acct.file.core.windows.net/s/f?sig=x',
                    requestId: 'r',
                    body: 'x',
                });
                assert.deepEqual(stats, { contentLength: 1, metadata: { a: '1' } });
            });
        });

        describe('SEC-AZST-02 maximum read size', function () {
            // loadFake() options for a share whose files report `size` without holding the bytes;
            // `calls` records the file calls.
            function sizedShare(size) {
                const calls = [];
                const fileClient = {
                    async getProperties() {
                        calls.push({ method: 'getProperties' });
                        return { contentLength: size, fileAttributes: 'Archive' };
                    },
                    async exists() {
                        return true;
                    },
                    async downloadToBuffer(offset, count) {
                        calls.push({ method: 'downloadToBuffer', offset, count });
                        return Buffer.alloc(0);
                    },
                };
                const directory = {
                    getDirectoryClient: () => directory,
                    getFileClient: () => fileClient,
                };
                return {
                    calls,
                    shareService: { getShareClient: () => ({ rootDirectoryClient: directory }) },
                };
            }

            it('SEC-AZST-02 [fixed] the default limit is 100 MiB, checked before the download', async function () {
                const big = sizedShare(100 * 1024 * 1024 + 1);
                await loadFake(
                    { type: 'azure-file-read', source: 'big.bin', actionRead: true },
                    big,
                );

                const { err } = await trigger(helper, 'n1', 'out', {});

                assert.equal(err.code, 'FILE_TOO_LARGE');
                assert.deepEqual(big.calls, [{ method: 'getProperties' }]);
            });

            it('SEC-AZST-02 [fixed] a file of exactly the limit is read with an explicit byte count', async function () {
                const content = Buffer.alloc(1024 * 1024, 7);
                share.addFile('in/one.bin', content);
                await loadFake({
                    type: 'azure-file-read',
                    source: 'in/one.bin',
                    actionRead: true,
                    maxFileSize: '1',
                });

                const { msg } = await trigger(helper, 'n1', 'out', {});

                assert.ok(msg.file.data.equals(content));
                share.addFile('in/one.bin', Buffer.alloc(1024 * 1024 + 1));
                const { err } = await trigger(helper, 'n1', 'out', {});
                assert.equal(err.code, 'FILE_TOO_LARGE');
                assert.equal(methods('downloadToBuffer').length, 1);
            });

            it('SEC-AZST-02 [fixed] Get Stat with Read reuses the stat for the size check', async function () {
                await loadFake({
                    type: 'azure-file-read',
                    source: 'in/report.txt',
                    actionRead: true,
                    actionStat: true,
                });

                const { msg } = await trigger(helper, 'n1', 'out', {});

                assert.equal(String(msg.file.data), 'report');
                assert.equal(methods('getProperties').length, 1);
            });

            it('SEC-AZST-02 [fixed] 0 restores the unbounded read; msg cannot raise or disable the limit', async function () {
                const big = sizedShare(64 * GIB);
                await loadFake({ type: 'azure-file-read', dynamic: true }, big);

                const { err } = await trigger(helper, 'n1', 'out', {
                    maxFileSize: 0,
                    file: { action: 'read', path: 'big.bin', maxFileSize: 0, limit: 0 },
                });
                assert.equal(err.code, 'FILE_TOO_LARGE');
                assert.equal(big.calls.filter((c) => c.method === 'downloadToBuffer').length, 0);

                await helper.unload();
                await loadFake(
                    {
                        type: 'azure-file-read',
                        source: 'big.bin',
                        actionRead: true,
                        maxFileSize: 0,
                    },
                    big,
                );
                const { msg } = await trigger(helper, 'n1', 'out', {});
                assert.ok(msg);
                assert.deepEqual(big.calls.slice(-1), [
                    { method: 'downloadToBuffer', offset: 0, count: undefined },
                ]);
            });

            it('SEC-AZST-02 [fixed] an invalid limit fails with INVALID_CONFIGURATION before any call', async function () {
                await loadFake({
                    type: 'azure-file-read',
                    source: 'in/report.txt',
                    actionRead: true,
                    maxFileSize: '-1',
                });

                const { err } = await trigger(helper, 'n1', 'out', {});

                assert.equal(err.code, 'INVALID_CONFIGURATION');
                assert.deepEqual(share.calls, []);
            });
        });

        describe('SEC-AZST-05 base directory and share names', function () {
            beforeEach(function () {
                share.addDir('in/sub');
                share.addFile('inx/report.txt', 'x');
                share.addFile('IN/report.txt', 'x');
            });

            const OUTSIDE = ['secret.txt', 'inx/report.txt', 'IN/report.txt', 'other/in/x', 'in'];

            // A create may target the base itself, so it is not in this table.
            for (const [type, fileFor] of MSG_PATHS.filter(([, f]) => f('').action !== 'create')) {
                it(`SEC-AZST-05 [fixed] ${msgPathLabel(type, fileFor)}: msg paths outside the base directory are refused before any call`, async function () {
                    await loadFake({ type, dynamic: true, baseDirectory: ' /in/ ' });

                    for (const outside of OUTSIDE) {
                        const { err } = await trigger(helper, 'n1', 'out', {
                            baseDirectory: '',
                            file: { ...fileFor(outside), baseDirectory: '' },
                        });
                        assert.equal(err.code, 'PATH_OUTSIDE_BASE', outside);
                    }
                    assert.deepEqual(share.calls, []);
                    assert.equal(share.readFile('secret.txt'), 'secret');
                });
            }

            it('SEC-AZST-05 [fixed] paths below the base directory work; the base itself can be listed and created', async function () {
                await loadFake({ type: 'azure-file-read', dynamic: true, baseDirectory: 'in' });
                const { msg } = await trigger(helper, 'n1', 'out', {
                    file: { action: 'read', path: 'in/report.txt' },
                });
                assert.equal(String(msg.file.data), 'report');

                await helper.unload();
                await loadFake({
                    type: 'azure-directory-action',
                    dynamic: true,
                    baseDirectory: 'in',
                    property: 'payload',
                });
                const listed = await trigger(helper, 'n1', 'out', {
                    file: { action: 'list', path: 'in' },
                });
                assert.deepEqual(listed.msg.payload.contents.map((c) => c.path).sort(), [
                    'in/report.txt',
                    'in/sub',
                ]);
                const created = await trigger(helper, 'n1', 'out', {
                    file: { action: 'create', path: 'in/new/deeper', recursive: true },
                });
                assert.ok(created.msg);
                assert.ok(share.dirs.has('in/new/deeper'));
                const root = await trigger(helper, 'n1', 'out', {
                    file: { action: 'list', path: '' },
                });
                assert.equal(root.err.code, 'PATH_OUTSIDE_BASE');
            });

            it('SEC-AZST-05 [fixed] a static path outside the base directory is refused as well', async function () {
                await loadFake({
                    type: 'azure-file-write',
                    target: 'secret.txt',
                    data: 'payload',
                    baseDirectory: 'in',
                });

                const { err } = await trigger(helper, 'n1', 'out', { payload: 'overwritten' });

                assert.equal(err.code, 'PATH_OUTSIDE_BASE');
                assert.equal(share.readFile('secret.txt'), 'secret');
            });

            it('SEC-AZST-05 [fixed] an invalid base directory fails with INVALID_CONFIGURATION before any call', async function () {
                for (const baseDirectory of ['in/../x', '..', 'a?b']) {
                    await loadFake({
                        type: 'azure-file-read',
                        source: 'in/report.txt',
                        actionRead: true,
                        baseDirectory,
                    });
                    const { err } = await trigger(helper, 'n1', 'out', {});
                    assert.equal(err.code, 'INVALID_CONFIGURATION', baseDirectory);
                    await helper.unload();
                }
                assert.deepEqual(share.calls, []);
            });

            it('SEC-AZST-05 [fixed] a share name from msg must be a plain share name', async function () {
                await loadFake({
                    type: 'azure-file-read',
                    shareName: 'share',
                    shareNameType: 'msg',
                    source: 'in/report.txt',
                    actionRead: true,
                });

                for (const name of ['..', '.', 'a/b', 'x?comp=list', 'x#y', 'a%2fb', 'a b']) {
                    const { err } = await trigger(helper, 'n1', 'out', { share: name });
                    assert.equal(err.code, 'INVALID_SHARE_NAME', name);
                }
                assert.deepEqual(fakes.requestedShares, []);

                const { msg } = await trigger(helper, 'n1', 'out', { share: 'share' });
                assert.equal(String(msg.file.data), 'report');
            });

            // Since the 2026-11-05 editor layout, the warning sits in the help's Advanced section.
            it('SEC-AZST-05 [fixed] the help of every msg-driven storage node warns about full share access', function () {
                for (const file of [
                    'file-read',
                    'file-write',
                    'file-transfer',
                    'directory-action',
                    'directory-transfer',
                ]) {
                    const html = fs.readFileSync(path.join(SRC, `${file}.html`), 'utf8');
                    const help = html.slice(html.indexOf('<script type="text/markdown"'));
                    const advanced = help.slice(help.indexOf('### Advanced'));
                    assert.notEqual(help.indexOf('### Advanced'), -1, file);
                    assert.match(
                        advanced,
                        /\*\*Warning\*\*:.*any share the credential reaches/,
                        file,
                    );
                    assert.match(advanced, /\*\*Base directory\*\*/, file);
                    assert.match(advanced, /SAS token scoped to one share/, file);
                }
            });
        });

        describe('SEC-AZST-06 listing and recursion limits', function () {
            it('SEC-AZST-06 [fixed] directory-watch fails a poll with more than Max items entries and emits nothing; exactly Max items, or 0, emits all', async function () {
                for (let i = 1; i <= 5; i++) share.addFile(`w/f${i}.txt`, String(i));
                const watch = (maxItems) => loadFake({ ...WATCH, source: 'w', maxItems });

                await watch(3);
                assert.deepEqual(await collect(helper, 'out', 200), []);
                assert.deepEqual(
                    errorLogs('n1').map((entry) => entry.msg.code),
                    ['TOO_MANY_ITEMS'],
                );
                assert.equal(methods('getProperties').length, 3, 'stops before the 4th lookup');

                for (const maxItems of [5, 0]) {
                    await helper.unload();
                    await watch(maxItems);
                    const messages = await collect(helper, 'out', 200);
                    assert.equal(messages.length, 5, String(maxItems));
                }
            });

            it('SEC-AZST-06 [fixed] directory-action list stops at Max items before requesting another page; msg cannot raise it', async function () {
                for (let i = 1; i <= 5; i++) share.addFile(`d/f${i}.txt`, String(i));
                share.pageSize = 2;
                await loadFake({
                    type: 'azure-directory-action',
                    dynamic: true,
                    maxItems: 3,
                    property: 'payload',
                });

                const { err } = await trigger(helper, 'n1', 'out', {
                    maxItems: 0,
                    file: { action: 'list', path: 'd', maxItems: 0, limit: 0 },
                });

                assert.equal(err.code, 'TOO_MANY_ITEMS');
                assert.equal(methods('listFilesAndDirectories').length, 1);
                assert.equal(methods('listFilesAndDirectories:page').length, 1);
            });

            it('SEC-AZST-06 [fixed] directory-action lists a directory of exactly Max items', async function () {
                for (let i = 1; i <= 5; i++) share.addFile(`d/f${i}.txt`, String(i));
                await loadFake({
                    type: 'azure-directory-action',
                    action: 'list',
                    source: 'd',
                    maxItems: 5,
                    property: 'payload',
                });

                const { msg } = await trigger(helper, 'n1', 'out', {});

                assert.equal(msg.payload.contents.length, 5);
            });

            it('SEC-AZST-06 [fixed] a recursive delete deeper than Max depth fails with TOO_DEEP; within it, and with 0, it completes', async function () {
                for (const source of ['d', 'e', 'f']) share.addFile(`${source}/a/b/c.txt`, 'c');
                const remove = (source, maxDepth) => ({
                    type: 'azure-directory-action',
                    action: 'delete',
                    source,
                    recursive: true,
                    maxDepth,
                });

                await loadFake(remove('d', 1));
                const { err } = await trigger(helper, 'n1', 'out', {});
                assert.equal(err.code, 'TOO_DEEP');
                assert.equal(share.readFile('d/a/b/c.txt'), 'c');
                assert.deepEqual(
                    methods('listFilesAndDirectories').map((call) => call.path),
                    ['d', 'd/a'],
                );

                for (const [source, maxDepth] of [
                    ['e', 2],
                    ['f', 0],
                ]) {
                    await helper.unload();
                    await loadFake(remove(source, maxDepth));
                    const { msg } = await trigger(helper, 'n1', 'out', {});
                    assert.equal(msg.file.deleted, true, String(maxDepth));
                    assert.equal(share.dirs.has(source), false);
                }
            });

            it('SEC-AZST-06 [fixed] a directory copy deeper than Max depth fails with TOO_DEEP; within it, and with 0, it completes', async function () {
                share.addFile('d/a/b/c.txt', 'c');
                const copy = (maxDepth, destination) => ({
                    type: 'azure-directory-transfer',
                    action: 'copy',
                    source: 'd',
                    destination,
                    recursive: true,
                    maxDepth,
                });

                await loadFake(copy(1, 'c1'));
                const { err } = await trigger(helper, 'n1', 'out', {});
                assert.equal(err.code, 'TOO_DEEP');
                assert.equal(share.files.has('c1/a/b/c.txt'), false);
                assert.equal(share.dirs.has('c1/a/b'), false);

                for (const [maxDepth, destination] of [
                    [2, 'c2'],
                    [0, 'c3'],
                ]) {
                    await helper.unload();
                    await loadFake(copy(maxDepth, destination));
                    const { msg } = await trigger(helper, 'n1', 'out', {});
                    assert.ok(msg, String(maxDepth));
                    assert.equal(share.readFile(`${destination}/a/b/c.txt`), 'c');
                }
            });
        });

        describe('SEC-AZST-07 credential type', function () {
            it('SEC-AZST-07 [fixed] auth-config can pin the Entra credential type', async function () {
                const CLIENT_ID = '00000000-0000-0000-0000-000000000001';
                // [auth-config fields, credential class, its constructor arguments]
                const cases = [
                    [{}, 'DefaultAzureCredential'],
                    [{ credentialType: 'default' }, 'DefaultAzureCredential'],
                    [{ credentialType: 'managedIdentity' }, 'ManagedIdentityCredential'],
                    [
                        {
                            credentialType: 'managedIdentity',
                            managedIdentityClientId: ` ${CLIENT_ID} `,
                        },
                        'ManagedIdentityCredential',
                        { clientId: CLIENT_ID },
                    ],
                    [{ credentialType: 'workloadIdentity' }, 'WorkloadIdentityCredential'],
                    [{ credentialType: 'environment' }, 'EnvironmentCredential'],
                ];
                const constructed = [];
                const identity = {};
                for (const [, name] of cases) {
                    identity[name] = class {
                        constructor(...args) {
                            constructed.push({ name, args });
                        }
                    };
                }
                const auth = (id, fields) => ({
                    id,
                    type: 'azure-auth-config',
                    authType: 'entra',
                    ...fields,
                });
                await helper.load(
                    [loadModule(path.join(SRC, 'auth-config.js'), { '@azure/identity': identity })],
                    [
                        ...cases.map(([fields], i) => auth(`c${i}`, fields)),
                        auth('c-unknown', { credentialType: 'azureCli' }),
                    ],
                );

                cases.forEach((_, i) => {
                    const node = helper.getNode(`c${i}`);
                    const credential = node.getCredential();
                    assert.equal(node.getCredential(), credential, 'cached');
                });
                assert.deepEqual(
                    constructed,
                    cases.map(([, name, ...args]) => ({ name, args })),
                );
                assert.throws(() => helper.getNode('c-unknown').getCredential(), {
                    code: 'INVALID_CONFIGURATION',
                });
            });
        });

        describe('SEC-AZST-08 request timeouts and close', function () {
            // [worker, the client method held past the deadline]
            const HELD = [
                [
                    { type: 'azure-file-read', source: 'in/report.txt', actionRead: true },
                    'downloadToBuffer',
                ],
                [
                    { type: 'azure-file-read', source: 'in/report.txt', actionExists: true },
                    'exists',
                ],
                [{ type: 'azure-file-write', target: 'in/new.txt', data: 'payload' }, 'uploadData'],
                [
                    {
                        type: 'azure-file-write',
                        action: 'append',
                        target: 'in/report.txt',
                        data: 'payload',
                    },
                    'resize',
                ],
                [
                    {
                        type: 'azure-file-transfer',
                        action: 'move',
                        source: 'in/report.txt',
                        destination: 'in/moved.txt',
                    },
                    'rename',
                ],
                [
                    {
                        type: 'azure-file-transfer',
                        action: 'copy',
                        source: 'in/report.txt',
                        destination: 'in/copy.txt',
                    },
                    'uploadRange',
                ],
                [
                    { type: 'azure-directory-action', action: 'list', source: 'in' },
                    'listFilesAndDirectories',
                ],
                [
                    {
                        type: 'azure-directory-action',
                        action: 'delete',
                        source: 'in',
                        recursive: true,
                    },
                    'listFilesAndDirectories',
                ],
                [
                    {
                        type: 'azure-directory-transfer',
                        action: 'copy',
                        source: 'in',
                        destination: 'copied',
                        recursive: true,
                    },
                    'downloadToBuffer',
                ],
                [
                    {
                        type: 'azure-directory-transfer',
                        action: 'move',
                        source: 'in',
                        destination: 'moved',
                    },
                    'rename',
                ],
            ];

            for (const [worker, method] of HELD) {
                const label = worker.action ? `${worker.type} ${worker.action}` : worker.type;
                it(`SEC-AZST-08 [fixed] ${label}: a ${method} call that outlives the request timeout fails with TIMEOUT`, async function () {
                    await loadFake(worker, { timeoutMs: 50 });
                    // Never released: only the deadline can end the call.
                    share.gateOnce(method);

                    const started = Date.now();
                    const { err } = await trigger(helper, 'n1', 'out', { payload: 'data' });

                    assert.equal(err.code, 'TIMEOUT');
                    assert.equal(err.cause.name, 'AbortError');
                    assert.ok(Date.now() - started < 1000);
                    const signals = share.signals.filter((entry) => entry.method === method);
                    assert.equal(signals.at(-1).signal.aborted, true);
                });
            }

            it('SEC-AZST-08 [fixed] directory-watch reports a listing that outlives the request timeout as TIMEOUT', async function () {
                share.gateOnce('listFilesAndDirectories', 'in');
                await loadFake({ ...WATCH, source: 'in' }, { timeoutMs: 50 });
                await delay(200);

                assert.deepEqual(
                    errorLogs('n1').map((entry) => entry.msg.code),
                    ['TIMEOUT'],
                );
            });

            it('SEC-AZST-08 [fixed] closing directory-watch aborts its listing and properties requests in flight', async function () {
                share.addFile('w/a.txt', 'a');
                share.addDir('w/sub');
                const property = share.gateOnce('getProperties', 'w/a.txt');
                await loadFake({ ...WATCH, source: 'w' });
                await property.reached;
                const counts = { sends: 0, errors: 0 };
                const node = helper.getNode('n1');
                node.on('call:send', () => (counts.sends += 1));
                node.on('call:error', () => (counts.errors += 1));

                await helper.unload();
                await delay(20);

                const signals = share.signals.filter((entry) => entry.path.startsWith('w'));
                assert.ok(signals.length >= 2);
                for (const entry of signals) assert.equal(entry.signal.aborted, true, entry.method);
                assert.deepEqual(counts, { sends: 0, errors: 0 });
            });

            it('SEC-AZST-08 [fixed] the deadline reaches the real SDK transport', async function () {
                await loadReal({
                    authType: 'sas',
                    credentials: { sasToken: SAS },
                    worker: STAT_A,
                    timeoutMs: 50,
                });
                service.stall = true;

                const { err } = await trigger(helper, 'n1', 'out', {});

                assert.equal(err.code, 'TIMEOUT');
                assert.equal(service.requests.length, 1);
                assert.ok(!util.inspect(err, { depth: null }).includes(SAS_SIG));
            });

            it('SEC-AZST-08 [fixed] file-config reads the request timeout from its configuration only', async function () {
                const values = [
                    [undefined, 300000],
                    ['', 300000],
                    ['0', 0],
                    [1500, 1500],
                    ['-1', 'INVALID_CONFIGURATION'],
                    ['1.5', 'INVALID_CONFIGURATION'],
                ];
                for (const [timeoutMs, expected] of values) {
                    await loadReal({ authType: 'entra', worker: STAT_A, timeoutMs });
                    const cfg = helper.getNode('cfg');
                    if (typeof expected === 'number') {
                        assert.equal(cfg.getRequestTimeoutMs(), expected, String(timeoutMs));
                    } else {
                        assert.throws(() => cfg.getRequestTimeoutMs(), { code: expected });
                    }
                    await helper.unload();
                }
                assert.deepEqual(service.requests, []);
            });
        });
    });
});
