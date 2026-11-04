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
const { FakeShareServiceClient, fakeConfigNode } = require('./helpers/fake-share');
const { trigger, collect } = require('./helpers/harness');
const fileReadNode = require('../src/file-read.js');
const fileWriteNode = require('../src/file-write.js');
const fileTransferNode = require('../src/file-transfer.js');
const directoryActionNode = require('../src/directory-action.js');
const directoryTransferNode = require('../src/directory-transfer.js');
const directoryWatchNode = require('../src/directory-watch.js');

helper.init(require.resolve('node-red'));

// Security audit of the Azure Files slice (auth-config, file-config and the six storage nodes).
// Threat model: msg and remote data are untrusted, the flow author is trusted. Tests titled
// "[open]" assert the desired behavior of an open finding and are pending until it is fixed;
// "[guard]" tests pin properties that are secure today.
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
// (decoded) to contents; `deny` answers every request with 403 AuthenticationFailed. Each request
// is recorded with its URL, lower-cased headers and decoded share-relative path.
function fakeFilesService() {
    const service = { requests: [], files: new Map([['a.txt', 'hello']]), deny: false };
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
        it.skip('SEC-AZST-01 [open] file-read stat output carries no credential material (Entra bearer token)', async function () {
            await loadReal({ authType: 'entra', module: fileReadNode, worker: STAT_A });

            const { msg } = await trigger(helper, 'n1', 'out', {});

            assert.equal(msg.file.stats.size, 5);
            assert.ok(service.requests.some((r) => r.headers.authorization === `Bearer ${BEARER}`));
            assert.ok(!JSON.stringify(msg.file).includes(BEARER), 'msg.file serializes the token');
            assert.ok(!util.inspect(msg.file, { depth: null }).includes(BEARER));
        });

        // Demonstrates: directory-watch emits the raw getProperties() result as msg.file.stats; its
        // `_response.request.url` carries the SAS signature.
        it.skip('SEC-AZST-01 [open] directory-watch events carry no credential material (SAS signature)', async function () {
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
    it.skip('SEC-AZST-02 [open] file-read refuses to buffer a file larger than a size limit', async function () {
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
        assert.ok(
            downloads.every((call) => typeof call.count === 'number' && call.count < 64 * GIB),
            `unbounded download: ${JSON.stringify(downloads)}`,
        );
    });

    // Demonstrates: the SDK's rename() splits its destination at '?' and sets the rest as the
    // request query, so a msg destination adds (authenticated) query parameters.
    it.skip('SEC-AZST-03 [open] a move destination cannot add query parameters to the rename request', async function () {
        await loadReal({
            authType: 'entra',
            module: fileTransferNode,
            worker: { type: 'azure-file-transfer', dynamic: true },
        });

        await trigger(helper, 'n1', 'out', {
            file: { action: 'move', source: 'a.txt', destination: 'b.txt?sec-azst-injected=1' },
        });

        const injected = service.requests.filter((r) =>
            new URL(r.url).searchParams.has('sec-azst-injected'),
        );
        assert.deepEqual(
            injected.map((r) => r.url),
            [],
        );
    });

    // Demonstrates: file-config enforces HTTPS only for the service URL; a connection string's
    // endpoint (DefaultEndpointsProtocol=http or FileEndpoint=http://...) is used as given.
    it.skip('SEC-AZST-04 [open] a connection-string endpoint must use HTTPS before credentials are sent', async function () {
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

        it('SEC-AZST-12 [guard] encoded dot segments and URL metacharacters in a msg path stay literal inside the share', async function () {
            await loadReal({
                authType: 'sas',
                credentials: { sasToken: SAS },
                module: fileReadNode,
                worker: { type: 'azure-file-read', dynamic: true },
            });
            const literals = [
                '%2e%2e/%2E%2E/other/secret.txt',
                '.%2e/x.txt',
                'a/..%2f..%2fother',
                'x#frag?y=1&comp=list',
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

        it('SEC-AZST-16 [guard] the storage modules use no local filesystem, process or raw network API', async function () {
            const { required, registrations } = await auditRegistration();

            assert.equal(registrations.length, STORAGE_MODULES.length);
            assert.deepEqual([...new Set(required)].sort(), [
                '@azure/identity',
                '@azure/storage-file-share',
                '@faigle/node-red-runtime-utils',
                'path',
            ]);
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
});
