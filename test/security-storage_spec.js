'use strict';

const assert = require('assert/strict');
const path = require('path');
const util = require('util');
const vm = require('vm');
const fs = require('fs');
const helper = require('node-red-node-test-helper');
const shareSdk = require('@azure/storage-file-share');
const catchNode = require('@node-red/nodes/core/common/25-catch.js');
const loadModule = require('./helpers/load-module');
const {
    FakeShareServiceClient,
    fakeConfigNode,
    FAKE_SAS_SIGNATURE,
    FAKE_BEARER_TOKEN,
} = require('./helpers/fake-share');
const { trigger, collect, delay } = require('./helpers/harness');
const fileReadNode = require('../src/file-read.js');
const fileWriteNode = require('../src/file-write.js');
const fileTransferNode = require('../src/file-transfer.js');
const directoryActionNode = require('../src/directory-action.js');
const directoryTransferNode = require('../src/directory-transfer.js');
const directoryWatchNode = require('../src/directory-watch.js');
const safety = require('../src/lib/storage-safety');

helper.init(require.resolve('node-red'));

// Security audit of the Azure Files slice (auth-config, file-config and the six storage nodes).
// Threat model: msg and remote data are untrusted, the flow author is trusted. Tests titled
// "[fixed]" assert the behavior that fixed a finding; "[guard]" tests pin properties that were
// already secure at the audit.
//
// Two kinds of fixture, neither of which leaves the process:
// - the in-memory fake share (helpers/fake-share.js) behind a stub azure-file-config, as the
//   other storage tests use it;
// - the REAL auth-config, file-config and @azure/storage-file-share SDK, loaded through
//   helpers/load-module.js. Only the SDK's transport is replaced (its `httpClient` option) by
//   fakeFilesService() below, and DefaultAzureCredential by a constant token source. The SDK's own
//   URL building, SAS handling, auth headers, error parsing and response objects all run.

const SRC = path.join(__dirname, '../src');
const SERVICE_URL = 'https://secacct.file.example.test';
const BEARER = 'sec-azst-bearer-token-0001';
const SAS_SIG = 'SECAZSTSIGNATURE0001';
const SAS = `sv=2024-11-04&ss=f&srt=sco&sp=rwdl&se=2099-01-01T00:00:00Z&sig=${SAS_SIG}`;
const ACCOUNT_KEY_RAW = 'sec-azst-account-key-material-0001';
const ACCOUNT_KEY = Buffer.from(ACCOUNT_KEY_RAW).toString('base64');
const GIB = 1024 ** 3;

// The Azure Files REST service as the SDK's transport sees it. `files` maps share-relative paths
// (decoded) to contents; `deny` answers every request with 403 AuthenticationFailed; `stall` holds
// every request until its abort signal fires, as a hung connection would. Each request is
// recorded with its URL, lower-cased headers and decoded share-relative path.
function fakeFilesService() {
    const service = {
        requests: [],
        files: new Map([['a.txt', 'hello']]),
        deny: false,
        stall: false,
    };
    const xml = { 'content-type': 'application/xml' };

    function listing(dirPath) {
        const prefix = dirPath ? `${dirPath}/` : '';
        const entries = [...service.files.keys()]
            .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
            .map(
                (key) =>
                    `<File><Name>${key.slice(prefix.length)}</Name><Properties>` +
                    `<Content-Length>${service.files.get(key).length}</Content-Length>` +
                    '</Properties></File>',
            )
            .join('');
        return (
            '<?xml version="1.0" encoding="utf-8"?>' +
            `<EnumerationResults ServiceEndpoint="${SERVICE_URL}/" ShareName="share" ` +
            `DirectoryPath="${dirPath}"><Entries>${entries}</Entries><NextMarker />` +
            '</EnumerationResults>'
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
                return reply(
                    403,
                    { ...xml, 'x-ms-error-code': 'AuthenticationFailed' },
                    request.method === 'HEAD'
                        ? undefined
                        : '<?xml version="1.0" encoding="utf-8"?><Error>' +
                              '<Code>AuthenticationFailed</Code>' +
                              '<Message>Server failed to authenticate the request.</Message>' +
                              '</Error>',
                );
            }
            if (url.searchParams.get('comp') === 'list') return reply(200, xml, listing(itemPath));
            if (url.searchParams.get('comp') === 'rename') return reply(200);
            if (url.searchParams.get('restype') === 'directory') {
                return reply(200, { etag: '"0x2"', 'x-ms-file-attributes': 'Directory' });
            }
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

// n1 (wired to `out`) on the fake share behind a stub azure-file-config.
function loadFake(module, worker, service) {
    return helper.load(
        [fakeConfigNode(service), module],
        [
            { id: 'f1', type: 'tab' },
            { id: 'cfg', type: 'azure-file-config' },
            {
                id: 'n1',
                z: 'f1',
                config: 'cfg',
                shareName: 'share',
                shareNameType: 'str',
                wires: [['out']],
                ...worker,
            },
            { id: 'out', z: 'f1', type: 'helper' },
        ],
    );
}

// Resolves with the next message that reaches helper node `id`.
function nextMessage(id, ms = 1500) {
    const node = helper.getNode(id);
    return new Promise((resolve, reject) => {
        const onInput = (msg) => {
            clearTimeout(timer);
            resolve(msg);
        };
        const timer = setTimeout(() => {
            node.removeListener('input', onInput);
            reject(new Error(`No message reached ${id} within ${ms}ms`));
        }, ms);
        node.once('input', onInput);
    });
}

const STAT_A = { type: 'azure-file-read', source: 'a.txt', actionStat: true };

describe('azure-apps storage security (SEC-AZST)', function () {
    this.timeout(5000);

    let service; // fake transport for the real SDK
    let sdkLog;

    beforeEach(function (done) {
        service = fakeFilesService();
        sdkLog = { clients: [], scopes: [] };
        helper.startServer(done);
    });

    afterEach(function (done) {
        delete process.env.SEC_AZST_PATH;
        helper.unload();
        helper.stopServer(done);
    });

    // n1 (wired to `out`) with the real config nodes, plus a Catch node wired to `caught`.
    function loadReal({ authType, accountName, credentials = {}, module, worker, ...fileConfig }) {
        return helper.load(
            [...realConfigModules(service, sdkLog), module, catchNode],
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
                {
                    id: 'n1',
                    z: 'f1',
                    config: 'cfg',
                    shareName: 'share',
                    shareNameType: 'str',
                    wires: [['out']],
                    ...worker,
                },
                { id: 'out', z: 'f1', type: 'helper' },
                { id: 'c1', z: 'f1', type: 'catch', wires: [['caught']] },
                { id: 'caught', z: 'f1', type: 'helper' },
            ],
            { auth: credentials },
        );
    }

    describe('SEC-AZST-01 credentials in emitted SDK response objects', function () {
        // Demonstrates: msg.file.stats is spread from the SDK's getProperties() result, whose
        // enumerable `_response.request` holds the request headers, including the Entra bearer token.
        it('SEC-AZST-01 [fixed] file-read stat output carries no credential material (Entra bearer token)', async function () {
            await loadReal({ authType: 'entra', module: fileReadNode, worker: STAT_A });

            const { msg } = await trigger(helper, 'n1', 'out', {});

            assert.equal(msg.file.stats.size, 5);
            assert.ok(service.requests.some((r) => r.headers.authorization === `Bearer ${BEARER}`));
            assert.ok(!JSON.stringify(msg.file).includes(BEARER), 'msg.file serializes the token');
            assert.ok(!util.inspect(msg.file, { depth: null }).includes(BEARER));
        });

        // Demonstrates: directory-watch emits the raw getProperties() result as msg.file.stats; its
        // `_response.request.url` carries the SAS signature.
        it('SEC-AZST-01 [fixed] directory-watch events carry no credential material (SAS signature)', async function () {
            await loadReal({
                authType: 'sas',
                credentials: { sasToken: SAS },
                module: directoryWatchNode,
                worker: {
                    type: 'azure-directory-watch',
                    source: '',
                    pollInterval: 60000,
                    awaitWriteFinish: false,
                },
            });

            const messages = await collect(helper, 'out', 300);

            assert.deepEqual(
                messages.map((m) => m.file.path),
                ['a.txt'],
            );
            assert.ok(service.requests.every((r) => r.url.includes(SAS_SIG)));
            assert.ok(!JSON.stringify(messages[0].file).includes(SAS_SIG), 'SAS in msg.file');
            assert.ok(!util.inspect(messages[0].file, { depth: null }).includes(SAS_SIG));
        });
    });

    // Demonstrates: file-read calls downloadToBuffer(0, undefined); the real SDK then allocates
    // Buffer.alloc(contentLength) for whatever size the share reports (up to 4 TiB per file).
    it('SEC-AZST-02 [fixed] file-read refuses to buffer a file larger than a size limit', async function () {
        const downloads = [];
        const fileClient = {
            async getProperties() {
                return { contentLength: 64 * GIB, fileAttributes: 'Archive' };
            },
            async exists() {
                return true;
            },
            // A real client would allocate 64 GiB here; the stub only records the request.
            async downloadToBuffer(offset, count) {
                downloads.push({ offset, count });
                return Buffer.from('x');
            },
        };
        const directory = { getDirectoryClient: () => directory, getFileClient: () => fileClient };
        const bigShare = { getShareClient: () => ({ rootDirectoryClient: directory }) };
        await loadFake(
            fileReadNode,
            { type: 'azure-file-read', source: 'big.bin', actionRead: true },
            bigShare,
        );

        const result = await trigger(helper, 'n1', 'out', {});

        assert.ok(result.err, 'an oversized file is emitted instead of refused');
        assert.equal(result.err.code, 'FILE_TOO_LARGE');
        assert.ok(
            downloads.every((call) => typeof call.count === 'number' && call.count < 64 * GIB),
            `unbounded download: ${JSON.stringify(downloads)}`,
        );
        assert.deepEqual(downloads, [], 'refused before any download');
    });

    // Demonstrates: the SDK's rename() splits its destination at '?' and sets the rest as the
    // request query, so a msg destination adds (authenticated) query parameters.
    it('SEC-AZST-03 [fixed] a move destination cannot add query parameters to the rename request', async function () {
        await loadReal({
            authType: 'entra',
            module: fileTransferNode,
            worker: { type: 'azure-file-transfer', dynamic: true },
        });

        const { err } = await trigger(helper, 'n1', 'out', {
            file: { action: 'move', source: 'a.txt', destination: 'b.txt?sec-azst-injected=1' },
        });

        const injected = service.requests.filter((r) =>
            new URL(r.url).searchParams.has('sec-azst-injected'),
        );
        assert.deepEqual(
            injected.map((r) => r.url),
            [],
        );
        assert.equal(err.code, 'INVALID_PATH');
        assert.deepEqual(service.requests, [], 'refused before any request');
    });

    // Demonstrates: file-config enforces HTTPS only for the service URL; a connection string's
    // endpoint (DefaultEndpointsProtocol=http or FileEndpoint=http://...) is used as given.
    it('SEC-AZST-04 [fixed] a connection-string endpoint must use HTTPS before credentials are sent', async function () {
        await loadReal({
            authType: 'connectionString',
            credentials: {
                connectionString: `FileEndpoint=http://secacct.file.example.test;SharedAccessSignature=${SAS}`,
            },
            module: fileReadNode,
            worker: STAT_A,
        });

        const result = await trigger(helper, 'n1', 'out', {});

        assert.deepEqual(
            service.requests.filter((r) => r.url.startsWith('http:')).map((r) => r.url),
            [],
        );
        assert.ok(result.err, 'a cleartext endpoint is used instead of refused');
        assert.equal(result.err.code, 'INVALID_SERVICE_URL');
        assert.deepEqual(sdkLog.clients, [], 'refused before a client exists');
    });

    describe('SSRF and credential routing', function () {
        it('SEC-AZST-09 [guard] msg cannot redirect the endpoint, share or credential of a storage request', async function () {
            await loadReal({
                authType: 'entra',
                module: fileReadNode,
                worker: { type: 'azure-file-read', dynamic: true },
            });
            const attacker = 'https://attacker.example.test';
            const overrides = {
                serviceUrl: attacker,
                endpoint: attacker,
                url: attacker,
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

        for (const [label, fileConfig, code] of [
            [
                'a service URL of type msg',
                { serviceUrl: 'endpoint', serviceUrlType: 'msg' },
                'INVALID_CONFIGURATION',
            ],
            [
                'an http:// service URL',
                { serviceUrl: 'http://secacct.file.example.test' },
                'INVALID_SERVICE_URL',
            ],
        ]) {
            it(`SEC-AZST-10 [guard] file-config rejects ${label} before any client, token or request`, async function () {
                await loadReal({
                    authType: 'entra',
                    module: fileReadNode,
                    worker: STAT_A,
                    ...fileConfig,
                });

                const { err } = await trigger(helper, 'n1', 'out', {
                    endpoint: 'https://attacker.example.test',
                });

                assert.equal(err.code, code);
                assert.deepEqual(sdkLog.clients, []);
                assert.deepEqual(sdkLog.scopes, []);
                assert.deepEqual(service.requests, []);
            });
        }
    });

    describe('path traversal', function () {
        let fakes;
        let share;

        beforeEach(function () {
            fakes = new FakeShareServiceClient();
            share = fakes.share('share');
            share.addFile('in/report.txt', 'report');
            share.addFile('secret.txt', 'secret');
        });

        const TRAVERSALS = [
            '../secret.txt',
            'in/../../secret.txt',
            '..\\..\\secret.txt',
            'in/./x.txt',
            ' .. ',
        ];
        const DYNAMIC = [
            [fileReadNode, 'azure-file-read', (p) => ({ action: 'read', path: p })],
            [fileWriteNode, 'azure-file-write', (p) => ({ action: 'write', path: p, data: 'x' })],
            [
                fileTransferNode,
                'azure-file-transfer',
                (p) => ({ action: 'copy', source: 'in/report.txt', destination: p }),
            ],
            [
                directoryActionNode,
                'azure-directory-action',
                (p) => ({ action: 'delete', path: p, recursive: true }),
            ],
            [
                directoryTransferNode,
                'azure-directory-transfer',
                (p) => ({ action: 'copy', source: 'in', destination: p, recursive: true }),
            ],
        ];

        for (const [module, type, fileFor] of DYNAMIC) {
            it(`SEC-AZST-11 [guard] ${type}: dot segments in a msg path are rejected before any storage call`, async function () {
                await loadFake(module, { type, dynamic: true }, fakes);

                for (const traversal of TRAVERSALS) {
                    const { err } = await trigger(helper, 'n1', 'out', {
                        file: fileFor(traversal),
                    });
                    assert.equal(err.code, 'INVALID_PATH', traversal);
                }
                assert.deepEqual(share.calls, []);
            });
        }

        // Since the SEC-AZST-03 fix, '?' (never a legal Azure Files name character) is refused
        // before any request; '#', '&', '=' and '%' still stay literal.
        it('SEC-AZST-12 [guard] encoded dot segments and URL metacharacters in a msg path stay literal inside the share', async function () {
            await loadReal({
                authType: 'sas',
                credentials: { sasToken: SAS },
                module: fileReadNode,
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
            await loadFake(
                fileReadNode,
                {
                    type: 'azure-file-read',
                    source: '"in/" & name',
                    sourceType: 'jsonata',
                    actionRead: true,
                },
                fakes,
            );

            for (const name of ['../secret.txt', '..\\secret.txt', 'x/../../secret.txt']) {
                const { err } = await trigger(helper, 'n1', 'out', { name });
                assert.equal(err.code, 'INVALID_PATH', name);
            }
            assert.deepEqual(share.calls, []);

            const { msg } = await trigger(helper, 'n1', 'out', { name: 'report.txt' });
            assert.equal(msg.file.path, 'in/report.txt');
        });

        it('SEC-AZST-14 [guard] a dynamic recursive delete cannot target the share root', async function () {
            await loadFake(
                directoryActionNode,
                { type: 'azure-directory-action', dynamic: true },
                fakes,
            );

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
            await loadFake(fileReadNode, { type: 'azure-file-read', dynamic: true }, fakes);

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
            const requireSpy = new Proxy(
                {},
                {
                    getOwnPropertyDescriptor(target, id) {
                        audit.required.push(id);
                        return undefined;
                    },
                },
            );
            const modules = STORAGE_MODULES.map((name) => {
                const register = loadModule(path.join(SRC, `${name}.js`), requireSpy);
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

        // The shared helper module added by the SEC-AZST fixes is audited as well: it requires
        // nothing at all.
        it('SEC-AZST-16 [guard] the storage modules use no local filesystem, process or raw network API', async function () {
            const { required, registrations } = await auditRegistration();

            assert.equal(registrations.length, STORAGE_MODULES.length);
            assert.deepEqual([...new Set(required)].sort(), [
                './lib/storage-safety',
                '@azure/identity',
                '@azure/storage-file-share',
                '@faigle/node-red-runtime-utils',
                'path',
            ]);
            const libRequired = [];
            loadModule(
                path.join(SRC, 'lib/storage-safety.js'),
                new Proxy(
                    {},
                    {
                        getOwnPropertyDescriptor(target, id) {
                            libRequired.push(id);
                            return undefined;
                        },
                    },
                ),
            );
            assert.deepEqual(libRequired, []);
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
            const editors = new Map();
            const anything = () =>
                new Proxy(function () {}, { get: () => anything(), apply: () => anything() });
            const RED = {
                nodes: { registerType: (type, definition) => editors.set(type, definition) },
                validators: anything(),
                _: (key) => key,
            };
            for (const file of ['auth-config.html', 'file-config.html']) {
                const html = fs.readFileSync(path.join(SRC, file), 'utf8');
                for (const [, source] of html.matchAll(
                    /<script type="text\/javascript">([\s\S]*?)<\/script>/g,
                )) {
                    vm.runInNewContext(source, { RED, $: anything() });
                }
            }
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
                await loadReal({
                    authType: 'sas',
                    credentials: { sasToken: SAS },
                    module: fileReadNode,
                    worker,
                });
                setup(service);
                const caught = nextMessage('caught');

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
                module: fileReadNode,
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
        let fakes;
        let share;

        beforeEach(function () {
            fakes = new FakeShareServiceClient();
            share = fakes.share('share');
        });

        it('SEC-AZST-20 [guard] a file copy moves data in ranges of at most 4 MiB, never as one buffer', async function () {
            const content = Buffer.alloc(9 * 1024 * 1024, 7);
            share.addFile('in/big.bin', content);
            await loadFake(
                fileTransferNode,
                {
                    type: 'azure-file-transfer',
                    action: 'copy',
                    source: 'in/big.bin',
                    destination: 'out/big.bin',
                },
                fakes,
            );

            await trigger(helper, 'n1', 'out', {});

            const methods = share.calls.map((call) => call.method);
            assert.equal(methods.filter((m) => m === 'downloadToBuffer').length, 3);
            assert.equal(methods.filter((m) => m === 'uploadRange').length, 3);
            assert.ok(share.files.get('out/big.bin').data.equals(content));
        });

        it('SEC-AZST-21 [guard] directory-watch lists no directory below the configured depth', async function () {
            share.addFile('w/top.txt', 't');
            share.addFile('w/l1/l2/l3/deep.txt', 'd');
            await loadFake(
                directoryWatchNode,
                {
                    type: 'azure-directory-watch',
                    source: 'w',
                    depth: 1,
                    filterDirs: true,
                    pollInterval: 60000,
                    awaitWriteFinish: false,
                },
                fakes,
            );

            const messages = await collect(helper, 'out', 200);

            const listed = share.calls
                .filter((call) => call.method === 'listFilesAndDirectories')
                .map((call) => call.path);
            assert.deepEqual(listed.sort(), ['w', 'w/l1']);
            assert.deepEqual(messages.map((m) => m.file.path).sort(), [
                'w/l1',
                'w/l1/l2',
                'w/top.txt',
            ]);
        });

        it('SEC-AZST-22 [guard] a directory copy or move into its own subtree is refused before any storage call', async function () {
            share.addFile('in/a.txt', 'a');
            await loadFake(
                directoryTransferNode,
                { type: 'azure-directory-transfer', dynamic: true },
                fakes,
            );

            for (const action of ['copy', 'move']) {
                const { err } = await trigger(helper, 'n1', 'out', {
                    file: { action, source: 'in', destination: 'in/sub/copy', recursive: true },
                });
                assert.equal(err.code, 'INVALID_DESTINATION', action);
            }
            assert.deepEqual(share.calls, []);
        });
    });

    // Regression tests for the fixes of SEC-AZST-01 to SEC-AZST-08, on the fake share unless the
    // real SDK pipeline is what the fix depends on.
    describe('fixes', function () {
        let fakes;
        let share;

        beforeEach(function () {
            fakes = new FakeShareServiceClient();
            share = fakes.share('share');
            share.addFile('in/report.txt', 'report', {
                contentType: 'text/plain',
                metadata: { owner: 'flow' },
            });
            share.addFile('secret.txt', 'secret');
        });

        // n1 (wired to `out`) on the fake share, with a stub configuration that reports
        // `timeoutMs` as its request timeout when given.
        function loadOn(module, worker, { timeoutMs } = {}) {
            return helper.load(
                [fakeConfigNode(fakes, { timeoutMs }), module],
                [
                    { id: 'f1', type: 'tab' },
                    { id: 'cfg', type: 'azure-file-config' },
                    {
                        id: 'n1',
                        z: 'f1',
                        config: 'cfg',
                        shareName: 'share',
                        shareNameType: 'str',
                        wires: [['out']],
                        ...worker,
                    },
                    { id: 'out', z: 'f1', type: 'helper' },
                ],
            );
        }

        function errorLogs(id) {
            return helper
                .log()
                .args.map((args) => args[0])
                .filter((entry) => entry.id === id && entry.level === helper.log().ERROR);
        }

        const methods = (name) => share.calls.filter((call) => call.method === name);

        describe('SEC-AZST-01 stats are an allowlisted copy of the properties', function () {
            const leaks = (value) => {
                const text = JSON.stringify(value) + util.inspect(value, { depth: null });
                return text.includes(FAKE_SAS_SIGNATURE) || text.includes(FAKE_BEARER_TOKEN);
            };

            it('SEC-AZST-01 [fixed] the fake share returns an enumerable SDK response, as the real SDK does', async function () {
                const properties = await share.rootDirectoryClient
                    .getDirectoryClient('in')
                    .getFileClient('report.txt')
                    .getProperties();
                assert.ok(Object.keys(properties).includes('_response'));
                assert.ok(leaks(properties), 'the fixture carries credential material');
            });

            it('SEC-AZST-01 [fixed] file-read stats keep the file properties and drop the SDK response', async function () {
                await loadOn(fileReadNode, {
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
                assert.ok(!leaks(msg), 'msg carries the fake credentials');
            });

            it('SEC-AZST-01 [fixed] directory-watch stats keep the properties and drop the SDK response, also after a stability re-check', async function () {
                share.addDir('in/sub');
                await loadOn(directoryWatchNode, {
                    type: 'azure-directory-watch',
                    source: 'in',
                    filterDirs: true,
                    pollInterval: 60000,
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
                    assert.ok(!leaks(msg), 'msg carries the fake credentials');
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
                assert.ok(!safety.STAT_FIELDS.includes('_response'));
            });
        });

        describe('SEC-AZST-02 maximum read size', function () {
            // A file client that reports `size` without holding the bytes.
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
                    service: { getShareClient: () => ({ rootDirectoryClient: directory }) },
                };
            }

            it('SEC-AZST-02 [fixed] the default limit is 100 MiB, checked before the download', async function () {
                const big = sizedShare(100 * 1024 * 1024 + 1);
                await loadFake(
                    fileReadNode,
                    { type: 'azure-file-read', source: 'big.bin', actionRead: true },
                    big.service,
                );

                const { err } = await trigger(helper, 'n1', 'out', {});

                assert.equal(err.code, 'FILE_TOO_LARGE');
                assert.deepEqual(big.calls, [{ method: 'getProperties' }]);
            });

            it('SEC-AZST-02 [fixed] a file of exactly the limit is read with an explicit byte count', async function () {
                const content = Buffer.alloc(1024 * 1024, 7);
                share.addFile('in/one.bin', content);
                await loadOn(fileReadNode, {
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
                await loadOn(fileReadNode, {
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
                await loadFake(
                    fileReadNode,
                    { type: 'azure-file-read', dynamic: true },
                    big.service,
                );

                const { err } = await trigger(helper, 'n1', 'out', {
                    maxFileSize: 0,
                    file: { action: 'read', path: 'big.bin', maxFileSize: 0, limit: 0 },
                });
                assert.equal(err.code, 'FILE_TOO_LARGE');
                assert.equal(big.calls.filter((c) => c.method === 'downloadToBuffer').length, 0);

                await helper.unload();
                await loadFake(
                    fileReadNode,
                    {
                        type: 'azure-file-read',
                        source: 'big.bin',
                        actionRead: true,
                        maxFileSize: 0,
                    },
                    big.service,
                );
                const { msg } = await trigger(helper, 'n1', 'out', {});
                assert.ok(msg);
                assert.deepEqual(big.calls.slice(-1), [
                    { method: 'downloadToBuffer', offset: 0, count: undefined },
                ]);
            });

            it('SEC-AZST-02 [fixed] an invalid limit fails with INVALID_CONFIGURATION before any call', async function () {
                await loadOn(fileReadNode, {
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

        describe('SEC-AZST-03 characters Azure Files does not allow', function () {
            const CHARACTERS = ['?', '"', ':', '|', '<', '>', '*', '\u0001', '\u001f', '\u007f'];
            const NODES = [
                [fileReadNode, 'azure-file-read', (p) => ({ action: 'read', path: p })],
                [
                    fileWriteNode,
                    'azure-file-write',
                    (p) => ({ action: 'write', path: p, data: 'x' }),
                ],
                [
                    fileTransferNode,
                    'azure-file-transfer',
                    (p) => ({ action: 'move', source: 'in/report.txt', destination: p }),
                ],
                [
                    directoryActionNode,
                    'azure-directory-action',
                    (p) => ({ action: 'create', path: p }),
                ],
                [
                    directoryTransferNode,
                    'azure-directory-transfer',
                    (p) => ({ action: 'move', source: 'in', destination: p }),
                ],
            ];

            for (const [module, type, fileFor] of NODES) {
                it(`SEC-AZST-03 [fixed] ${type}: a msg path with a character Azure Files does not allow is rejected before any call`, async function () {
                    await loadOn(module, { type, dynamic: true });

                    for (const character of CHARACTERS) {
                        const { err } = await trigger(helper, 'n1', 'out', {
                            file: fileFor(`out/a${character}b`),
                        });
                        assert.equal(err.code, 'INVALID_PATH', JSON.stringify(character));
                    }
                    assert.deepEqual(share.calls, []);
                });
            }

            it('SEC-AZST-03 [fixed] a directory move destination cannot add query parameters (real SDK)', async function () {
                await loadReal({
                    authType: 'entra',
                    module: directoryTransferNode,
                    worker: { type: 'azure-directory-transfer', dynamic: true },
                });

                const { err } = await trigger(helper, 'n1', 'out', {
                    file: { action: 'move', source: 'in', destination: 'b?sec-azst-injected=1' },
                });

                assert.equal(err.code, 'INVALID_PATH');
                assert.deepEqual(service.requests, []);
            });

            it('SEC-AZST-03 [fixed] directory-watch rejects such a source path at startup', async function () {
                await loadOn(directoryWatchNode, {
                    type: 'azure-directory-watch',
                    source: 'in?comp=list',
                    pollInterval: 60000,
                });
                await delay(50);

                assert.deepEqual(
                    errorLogs('n1').map((entry) => entry.msg.code),
                    ['INVALID_PATH'],
                );
                assert.deepEqual(share.calls, []);
            });
        });

        describe('SEC-AZST-04 connection strings', function () {
            for (const [label, connectionString] of [
                [
                    'DefaultEndpointsProtocol=http',
                    `DefaultEndpointsProtocol=http;AccountName=secacct;AccountKey=${ACCOUNT_KEY};EndpointSuffix=example.test`,
                ],
                [
                    'an http FileEndpoint with an account key',
                    `DefaultEndpointsProtocol=https;AccountName=secacct;AccountKey=${ACCOUNT_KEY};FileEndpoint=http://secacct.file.example.test`,
                ],
            ]) {
                it(`SEC-AZST-04 [fixed] ${label} is refused before any client or request`, async function () {
                    await loadReal({
                        authType: 'connectionString',
                        credentials: { connectionString },
                        module: fileReadNode,
                        worker: STAT_A,
                    });

                    const { err } = await trigger(helper, 'n1', 'out', {});

                    assert.equal(err.code, 'INVALID_SERVICE_URL');
                    assert.ok(!err.message.includes(ACCOUNT_KEY));
                    assert.deepEqual(sdkLog.clients, []);
                    assert.deepEqual(service.requests, []);
                });
            }

            it('SEC-AZST-04 [fixed] an https connection string still works', async function () {
                await loadReal({
                    authType: 'connectionString',
                    credentials: {
                        connectionString: `DefaultEndpointsProtocol=https;AccountName=secacct;AccountKey=${ACCOUNT_KEY};FileEndpoint=${SERVICE_URL}`,
                    },
                    module: fileReadNode,
                    worker: STAT_A,
                });

                const { msg } = await trigger(helper, 'n1', 'out', {});

                assert.equal(msg.file.stats.size, 5);
                assert.ok(service.requests.length > 0);
                assert.ok(service.requests.every((r) => new URL(r.url).origin === SERVICE_URL));
            });
        });

        describe('SEC-AZST-05 base directory and share names', function () {
            beforeEach(function () {
                share.addDir('in/sub');
                share.addFile('inx/report.txt', 'x');
                share.addFile('IN/report.txt', 'x');
            });

            const OUTSIDE = ['secret.txt', 'inx/report.txt', 'IN/report.txt', 'other/in/x', 'in'];
            const NODES = [
                [fileReadNode, 'azure-file-read', (p) => ({ action: 'read', path: p })],
                [
                    fileWriteNode,
                    'azure-file-write',
                    (p) => ({ action: 'write', path: p, data: 'x' }),
                ],
                [
                    fileTransferNode,
                    'azure-file-transfer',
                    (p) => ({ action: 'copy', source: 'in/report.txt', destination: p }),
                ],
                [fileTransferNode, 'azure-file-transfer', (p) => ({ action: 'delete', source: p })],
                [
                    directoryActionNode,
                    'azure-directory-action',
                    (p) => ({ action: 'delete', path: p, recursive: true }),
                ],
                [
                    directoryTransferNode,
                    'azure-directory-transfer',
                    (p) => ({ action: 'copy', source: 'in/sub', destination: p, recursive: true }),
                ],
                [
                    directoryTransferNode,
                    'azure-directory-transfer',
                    (p) => ({ action: 'move', source: p, destination: 'in/moved' }),
                ],
            ];

            for (const [module, type, fileFor] of NODES) {
                const action = fileFor('x').action;
                it(`SEC-AZST-05 [fixed] ${type} ${action}: msg paths outside the base directory are refused before any call`, async function () {
                    await loadOn(module, { type, dynamic: true, baseDirectory: ' /in/ ' });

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
                await loadOn(fileReadNode, {
                    type: 'azure-file-read',
                    dynamic: true,
                    baseDirectory: 'in',
                });
                const { msg } = await trigger(helper, 'n1', 'out', {
                    file: { action: 'read', path: 'in/report.txt' },
                });
                assert.equal(String(msg.file.data), 'report');

                await helper.unload();
                await loadOn(directoryActionNode, {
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
                await loadOn(fileWriteNode, {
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
                    await loadOn(fileReadNode, {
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
                await loadOn(fileReadNode, {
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
                    assert.match(help, /\*\*Warning:\*\*.*any share the credential reaches/, file);
                    assert.match(help, /\*\*Base directory\*\*/, file);
                    assert.match(help, /SAS token scoped to one share/, file);
                }
            });
        });

        describe('SEC-AZST-06 listing and recursion limits', function () {
            it('SEC-AZST-06 [fixed] directory-watch fails a poll with more than Max items entries and emits nothing', async function () {
                for (let i = 1; i <= 5; i++) share.addFile(`w/f${i}.txt`, String(i));
                await loadOn(directoryWatchNode, {
                    type: 'azure-directory-watch',
                    source: 'w',
                    maxItems: 3,
                    pollInterval: 60000,
                    awaitWriteFinish: false,
                });

                const messages = await collect(helper, 'out', 200);

                assert.deepEqual(messages, []);
                assert.deepEqual(
                    errorLogs('n1').map((entry) => entry.msg.code),
                    ['TOO_MANY_ITEMS'],
                );
                assert.equal(methods('getProperties').length, 3, 'stops before the 4th lookup');
            });

            it('SEC-AZST-06 [fixed] directory-watch emits a poll of exactly Max items entries; 0 means no limit', async function () {
                for (let i = 1; i <= 5; i++) share.addFile(`w/f${i}.txt`, String(i));
                for (const maxItems of [5, 0]) {
                    await loadOn(directoryWatchNode, {
                        type: 'azure-directory-watch',
                        source: 'w',
                        maxItems,
                        pollInterval: 60000,
                        awaitWriteFinish: false,
                    });
                    const messages = await collect(helper, 'out', 200);
                    assert.equal(messages.length, 5, String(maxItems));
                    await helper.unload();
                }
            });

            it('SEC-AZST-06 [fixed] directory-action list stops at Max items before requesting another page; msg cannot raise it', async function () {
                for (let i = 1; i <= 5; i++) share.addFile(`d/f${i}.txt`, String(i));
                share.pageSize = 2;
                await loadOn(directoryActionNode, {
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
                await loadOn(directoryActionNode, {
                    type: 'azure-directory-action',
                    action: 'list',
                    source: 'd',
                    maxItems: 5,
                    property: 'payload',
                });

                const { msg } = await trigger(helper, 'n1', 'out', {});

                assert.equal(msg.payload.contents.length, 5);
            });

            it('SEC-AZST-06 [fixed] a recursive delete deeper than Max depth fails with TOO_DEEP', async function () {
                share.addFile('d/a/b/c.txt', 'c');
                await loadOn(directoryActionNode, {
                    type: 'azure-directory-action',
                    action: 'delete',
                    source: 'd',
                    recursive: true,
                    maxDepth: 1,
                });

                const { err } = await trigger(helper, 'n1', 'out', {});

                assert.equal(err.code, 'TOO_DEEP');
                assert.equal(share.readFile('d/a/b/c.txt'), 'c');
                assert.deepEqual(
                    methods('listFilesAndDirectories').map((call) => call.path),
                    ['d', 'd/a'],
                );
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

                await loadOn(directoryTransferNode, copy(1, 'c1'));
                const { err } = await trigger(helper, 'n1', 'out', {});
                assert.equal(err.code, 'TOO_DEEP');
                assert.equal(share.files.has('c1/a/b/c.txt'), false);
                assert.equal(share.dirs.has('c1/a/b'), false);

                for (const [maxDepth, destination] of [
                    [2, 'c2'],
                    [0, 'c3'],
                ]) {
                    await helper.unload();
                    await loadOn(directoryTransferNode, copy(maxDepth, destination));
                    const { msg } = await trigger(helper, 'n1', 'out', {});
                    assert.ok(msg, String(maxDepth));
                    assert.equal(share.readFile(`${destination}/a/b/c.txt`), 'c');
                }
            });

            it('SEC-AZST-06 [fixed] a recursive delete within Max depth and with 0 completes', async function () {
                share.addFile('d/a/b/c.txt', 'c');
                share.addFile('e/a/b/c.txt', 'c');
                for (const [maxDepth, source] of [
                    [2, 'd'],
                    [0, 'e'],
                ]) {
                    await loadOn(directoryActionNode, {
                        type: 'azure-directory-action',
                        action: 'delete',
                        source,
                        recursive: true,
                        maxDepth,
                    });
                    const { msg } = await trigger(helper, 'n1', 'out', {});
                    assert.equal(msg.file.deleted, true, String(maxDepth));
                    assert.equal(share.dirs.has(source), false);
                    await helper.unload();
                }
            });
        });

        describe('SEC-AZST-07 service URL and credential type', function () {
            for (const [label, serviceUrl] of [
                ['a SAS in the query string', `${SERVICE_URL}/?${SAS}`],
                ['any query string', `${SERVICE_URL}?comp=list`],
                ['user info', 'https://user:secret@secacct.file.example.test'],
            ]) {
                it(`SEC-AZST-07 [fixed] file-config rejects a service URL with ${label} before any client, token or request`, async function () {
                    await loadReal({
                        authType: 'entra',
                        module: fileReadNode,
                        worker: STAT_A,
                        serviceUrl,
                    });

                    const { err } = await trigger(helper, 'n1', 'out', {});

                    assert.equal(err.code, 'INVALID_SERVICE_URL');
                    assert.ok(!err.message.includes(SAS_SIG) && !err.message.includes('secret'));
                    assert.deepEqual(sdkLog.clients, []);
                    assert.deepEqual(sdkLog.scopes, []);
                    assert.deepEqual(service.requests, []);
                });
            }

            it('SEC-AZST-07 [fixed] auth-config can pin the Entra credential type', async function () {
                const constructed = [];
                const identity = Object.fromEntries(
                    [
                        'DefaultAzureCredential',
                        'ManagedIdentityCredential',
                        'WorkloadIdentityCredential',
                        'EnvironmentCredential',
                    ].map((name) => [
                        name,
                        class {
                            constructor(...args) {
                                constructed.push({ name, args });
                            }
                        },
                    ]),
                );
                const auth = (id, extra) => ({
                    id,
                    type: 'azure-auth-config',
                    authType: 'entra',
                    ...extra,
                });
                await helper.load(
                    [loadModule(path.join(SRC, 'auth-config.js'), { '@azure/identity': identity })],
                    [
                        auth('c-legacy', {}),
                        auth('c-default', { credentialType: 'default' }),
                        auth('c-system', { credentialType: 'managedIdentity' }),
                        auth('c-user', {
                            credentialType: 'managedIdentity',
                            managedIdentityClientId: ' 00000000-0000-0000-0000-000000000001 ',
                        }),
                        auth('c-workload', { credentialType: 'workloadIdentity' }),
                        auth('c-environment', { credentialType: 'environment' }),
                        auth('c-unknown', { credentialType: 'azureCli' }),
                    ],
                );

                for (const id of [
                    'c-legacy',
                    'c-default',
                    'c-system',
                    'c-user',
                    'c-workload',
                    'c-environment',
                ]) {
                    const credential = helper.getNode(id).getCredential();
                    assert.equal(helper.getNode(id).getCredential(), credential, 'cached');
                }
                assert.deepEqual(constructed, [
                    { name: 'DefaultAzureCredential', args: [] },
                    { name: 'DefaultAzureCredential', args: [] },
                    { name: 'ManagedIdentityCredential', args: [] },
                    {
                        name: 'ManagedIdentityCredential',
                        args: [{ clientId: '00000000-0000-0000-0000-000000000001' }],
                    },
                    { name: 'WorkloadIdentityCredential', args: [] },
                    { name: 'EnvironmentCredential', args: [] },
                ]);
                assert.throws(() => helper.getNode('c-unknown').getCredential(), {
                    code: 'INVALID_CONFIGURATION',
                });
            });
        });

        describe('SEC-AZST-08 request timeouts and close', function () {
            const HELD = [
                [
                    'azure-file-read read',
                    fileReadNode,
                    { type: 'azure-file-read', source: 'in/report.txt', actionRead: true },
                    'downloadToBuffer',
                ],
                [
                    'azure-file-read exists',
                    fileReadNode,
                    { type: 'azure-file-read', source: 'in/report.txt', actionExists: true },
                    'exists',
                ],
                [
                    'azure-file-write write',
                    fileWriteNode,
                    { type: 'azure-file-write', target: 'in/new.txt', data: 'payload' },
                    'uploadData',
                ],
                [
                    'azure-file-write append',
                    fileWriteNode,
                    {
                        type: 'azure-file-write',
                        action: 'append',
                        target: 'in/report.txt',
                        data: 'payload',
                    },
                    'resize',
                ],
                [
                    'azure-file-transfer move',
                    fileTransferNode,
                    {
                        type: 'azure-file-transfer',
                        action: 'move',
                        source: 'in/report.txt',
                        destination: 'in/moved.txt',
                    },
                    'rename',
                ],
                [
                    'azure-file-transfer copy',
                    fileTransferNode,
                    {
                        type: 'azure-file-transfer',
                        action: 'copy',
                        source: 'in/report.txt',
                        destination: 'in/copy.txt',
                    },
                    'uploadRange',
                ],
                [
                    'azure-directory-action list',
                    directoryActionNode,
                    { type: 'azure-directory-action', action: 'list', source: 'in' },
                    'listFilesAndDirectories',
                ],
                [
                    'azure-directory-action recursive delete',
                    directoryActionNode,
                    {
                        type: 'azure-directory-action',
                        action: 'delete',
                        source: 'in',
                        recursive: true,
                    },
                    'listFilesAndDirectories',
                ],
                [
                    'azure-directory-transfer copy',
                    directoryTransferNode,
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
                    'azure-directory-transfer move',
                    directoryTransferNode,
                    {
                        type: 'azure-directory-transfer',
                        action: 'move',
                        source: 'in',
                        destination: 'moved',
                    },
                    'rename',
                ],
            ];

            for (const [label, module, worker, method] of HELD) {
                it(`SEC-AZST-08 [fixed] ${label}: a ${method} call that outlives the request timeout fails with TIMEOUT`, async function () {
                    await loadOn(module, worker, { timeoutMs: 50 });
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
                await loadOn(
                    directoryWatchNode,
                    { type: 'azure-directory-watch', source: 'in', pollInterval: 60000 },
                    { timeoutMs: 50 },
                );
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
                await loadOn(directoryWatchNode, {
                    type: 'azure-directory-watch',
                    source: 'w',
                    pollInterval: 60000,
                    awaitWriteFinish: false,
                });
                await property.reached;
                const counts = { sends: 0, errors: 0 };
                const n1 = helper.getNode('n1');
                n1.on('call:send', () => (counts.sends += 1));
                n1.on('call:error', () => (counts.errors += 1));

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
                    module: fileReadNode,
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
                    await loadReal({
                        authType: 'entra',
                        module: fileReadNode,
                        worker: STAT_A,
                        timeoutMs,
                    });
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

        describe('editor options', function () {
            function definitions(file) {
                const registered = new Map();
                const anything = () =>
                    new Proxy(function () {}, { get: () => anything(), apply: () => anything() });
                const RED = {
                    nodes: { registerType: (type, definition) => registered.set(type, definition) },
                    validators: anything(),
                    _: (key) => key,
                };
                const html = fs.readFileSync(path.join(SRC, file), 'utf8');
                for (const [, source] of html.matchAll(
                    /<script type="text\/javascript">([\s\S]*?)<\/script>/g,
                )) {
                    vm.runInNewContext(source, { RED, $: anything() });
                }
                return { registered, html };
            }

            const BASE = {
                value: '',
                valid: ['', ' in ', 'in/sub', '\\in\\sub'],
                invalid: ['..', 'a/../b', 'a/./b', 'a?b', 'a:b', 'a*b', 'a\u0001b'],
            };
            const COUNT = (value) => ({
                value,
                valid: ['', '0', '7', 64, ' 8 '],
                invalid: ['-1', '1.5', 'x', '1e3'],
            });
            const OPTIONS = {
                'file-read.html': [
                    'azure-file-read',
                    {
                        baseDirectory: BASE,
                        maxFileSize: {
                            value: safety.DEFAULTS.maxFileSize,
                            valid: ['', '0', '100', '0.5', 2],
                            invalid: ['-1', 'x', '1e3'],
                        },
                    },
                ],
                'file-write.html': ['azure-file-write', { baseDirectory: BASE }],
                'file-transfer.html': ['azure-file-transfer', { baseDirectory: BASE }],
                'directory-action.html': [
                    'azure-directory-action',
                    {
                        baseDirectory: BASE,
                        maxItems: COUNT(safety.DEFAULTS.maxListItems),
                        maxDepth: COUNT(safety.DEFAULTS.maxDepth),
                    },
                ],
                'directory-transfer.html': [
                    'azure-directory-transfer',
                    { baseDirectory: BASE, maxDepth: COUNT(safety.DEFAULTS.maxDepth) },
                ],
                'directory-watch.html': [
                    'azure-directory-watch',
                    { maxItems: COUNT(safety.DEFAULTS.maxWatchItems) },
                ],
                'file-config.html': [
                    'azure-file-config',
                    { timeoutMs: COUNT(safety.DEFAULTS.timeoutMs) },
                ],
            };

            for (const [file, [type, options]] of Object.entries(OPTIONS)) {
                it(`SEC-AZST [fixed] ${type}: new options have the runtime defaults, validators and an editor row`, function () {
                    const { registered, html } = definitions(file);
                    const { defaults } = registered.get(type);
                    const prefix = type.endsWith('-config') ? 'node-config-input' : 'node-input';
                    for (const [name, { value, valid, invalid }] of Object.entries(options)) {
                        assert.equal(defaults[name].value, value, name);
                        for (const v of valid)
                            assert.equal(
                                defaults[name].validate(v),
                                true,
                                `${name} accepts ${JSON.stringify(v)}`,
                            );
                        for (const v of invalid)
                            assert.equal(
                                defaults[name].validate(v),
                                false,
                                `${name} rejects ${JSON.stringify(v)}`,
                            );
                        assert.match(html, new RegExp(`id="${prefix}-${name}"`));
                    }
                });
            }

            it('SEC-AZST-07 [fixed] auth-config offers exactly the runtime credential types, default first', function () {
                const { registered, html } = definitions('auth-config.html');
                const { defaults } = registered.get('azure-auth-config');
                assert.equal(defaults.credentialType.value, 'default');
                assert.equal(defaults.managedIdentityClientId.value, '');
                const select = html.slice(html.indexOf('id="node-config-input-credentialType"'));
                const offered = [
                    ...select.slice(0, select.indexOf('</select>')).matchAll(/value="([^"]+)"/g),
                ].map((m) => m[1]);
                assert.deepEqual(offered, require('../src/auth-config.js').CREDENTIAL_TYPES);
                assert.match(html, /id="node-config-input-managedIdentityClientId"/);
            });
        });
    });
});
