'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const loadModule = require('./helpers/load-module');
const { trigger, delay } = require('./helpers/harness');

helper.init(require.resolve('node-red'));
const ENDPOINT = 'https://service.example.invalid';
const cases = [
    {
        name: 'email-read',
        field: 'output',
        config: {},
        check: (value) => {
            assert.equal(value.action, 'read');
            assert.equal(value.count, 1);
        },
    },
    {
        name: 'email-write',
        field: 'target',
        config: {
            to: 'recipient@example.invalid',
            toType: 'str',
            subject: 'Synthetic',
            subjectType: 'str',
            body: 'Synthetic body',
            bodyType: 'str',
        },
        check: (value) => {
            assert.equal(value.status, 'sent');
            assert.equal(value.success, true);
        },
    },
    {
        name: 'email-transfer',
        field: 'target',
        config: { messageId: 'mail-1', messageIdType: 'str', destinationId: 'archive' },
        check: (value) => {
            assert.equal(value.action, 'transfer');
            assert.equal(value.success, true);
            assert.equal(value.apiResponse.id, 'moved-1');
        },
    },
    {
        name: 'document-intelligence',
        field: 'output',
        config: {
            modelId: 'prebuilt-read',
            documentData: 'https://documents.example.invalid/synthetic.pdf',
            documentDataType: 'str',
        },
        check: (value) => {
            assert.equal(value.status, 'succeeded');
            assert.equal(value.analysis.analyzeResult.content, 'synthetic document');
        },
    },
    {
        name: 'foundry-llm',
        field: 'output',
        metadata: 'foundry',
        config: {
            model: 'synthetic-model',
            input: 'prompt',
            inputType: 'str',
            includeRawResponse: true,
        },
        check: (value) => assert.equal(value, 'synthetic answer'),
        checkMeta: (value) => {
            assert.equal(value.outputText, 'synthetic answer');
            assert.equal(value.response.id, 'response-1');
        },
    },
    {
        name: 'ai-search-index',
        field: 'output',
        metadata: 'azureSearchIndex',
        config: { operation: 'get', indexName: 'sample', timeoutMs: 30000 },
        check: (value) => assert.equal(value.name, 'sample'),
        checkMeta: (value) => {
            assert.equal(value.operation, 'get');
            assert.equal(value.indexName, 'sample');
            assert.equal(value.httpStatus, 200);
        },
    },
    {
        name: 'ai-search-query',
        field: 'output',
        metadata: 'azureSearch',
        config: { indexName: 'sample', query: '*', queryType: 'str', timeoutMs: 30000 },
        check: (value) => assert.equal(value[0].id, 'document-1'),
        checkMeta: (value) => {
            assert.equal(value.documentsReturned, 1);
            assert.equal(value.indexName, 'sample');
        },
    },
    {
        name: 'ai-search-sync',
        field: 'output',
        metadata: 'azureSearchSync',
        config: {
            indexName: 'sample',
            documents: '[{"id":"document-1"}]',
            documentsType: 'json',
            batchSize: 500,
            timeoutMs: 30000,
        },
        check: (value) => {
            assert.equal(value.succeeded, 1);
            assert.equal(value.failed, 0);
        },
        checkMeta: (value) => {
            assert.equal(value.total, 1);
            assert.equal(value.succeeded, 1);
            assert.equal(value.results.length, 1);
        },
    },
];
const input = () => ({
    _msgid: 'synthetic-services',
    payload: 'keep',
    email: { keep: true },
    document: { keep: true },
    foundry: { keep: true },
    azureSearch: { keep: true },
    azureSearchIndex: { keep: true },
    azureSearchSync: { keep: true },
});
const strays = [];
async function until(condition) {
    for (let count = 0; count < 600 && !condition(); count++) await delay(5);
    assert.ok(condition(), 'expected asynchronous checkpoint');
}

describe('findings: optional Azure service outputs', function () {
    this.timeout(10000);
    let fixture;
    beforeEach(function (done) {
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        if (fixture) fixture.active = false;
        await new Promise((resolve) => helper.stopServer(resolve));
        helper.settings({});
    });
    after(function () {
        assert.deepEqual(strays, []);
    });

    async function load(spec, config = {}) {
        const owned = { active: true, calls: [], auth: 0 };
        fixture = owned;
        const active = () => {
            if (!owned.active) {
                strays.push(spec.name);
                throw new Error('retired service fixture');
            }
        };
        const json = (body, status = 200, headers = {}) =>
            new Response(JSON.stringify(body), {
                status,
                headers: {
                    'content-type': 'application/json',
                    'x-ms-request-id': 'request-1',
                    ...headers,
                },
            });
        const fetch = async (url, init = {}) => {
            active();
            const parsed = new URL(url);
            assert.equal(
                parsed.origin,
                spec.name.startsWith('email-') ? 'https://graph.microsoft.com' : ENDPOINT,
            );
            owned.calls.push({ url: parsed.toString(), method: init.method || 'GET' });
            switch (spec.name) {
                case 'email-read':
                    return json({ value: [{ id: 'mail-1', subject: 'Synthetic' }] });
                case 'email-write':
                    return new Response(null, { status: 202 });
                case 'email-transfer':
                    return json({ id: 'moved-1' });
                case 'document-intelligence':
                    return init.method === 'POST'
                        ? json({}, 202, {
                              'operation-location': ENDPOINT + '/operations/1',
                              'retry-after': '0',
                          })
                        : json({
                              status: 'succeeded',
                              analyzeResult: { content: 'synthetic document' },
                          });
                case 'ai-search-index':
                    return json({ name: 'sample', fields: [] });
                case 'ai-search-query':
                    return json({ value: [{ id: 'document-1' }], '@odata.count': 1 });
                case 'ai-search-sync':
                    return json(
                        owned.response || {
                            value: [{ key: 'document-1', status: true, statusCode: 200 }],
                        },
                    );
                default:
                    assert.fail('unmocked service route');
            }
        };
        const overrides = {
            openai: {
                OpenAI: class {
                    constructor() {
                        active();
                        this.responses = {
                            create: async () => {
                                active();
                                owned.calls.push({ sdk: 'responses.create' });
                                return (
                                    owned.response || {
                                        id: 'response-1',
                                        _request_id: 'request-1',
                                        model: 'synthetic-model',
                                        status: 'completed',
                                        output_text: 'synthetic answer',
                                        usage: { total_tokens: 3 },
                                    }
                                );
                            },
                        };
                    }
                },
            },
        };
        const module = loadModule(
            path.join(__dirname, '../src', spec.name + '.js'),
            overrides,
            fetch,
        );
        function fakeConfig(RED) {
            function Config(config) {
                RED.nodes.createNode(this, config);
                this.authType = 'apiKey';
                this.userId = 'mailbox@example.invalid';
                this.userIdType = 'str';
                this.getApiKey = () => {
                    active();
                    owned.auth++;
                    return 'synthetic-key';
                };
                this.getToken = async () => {
                    active();
                    owned.auth++;
                    return 'synthetic-token';
                };
            }
            RED.nodes.registerType('synthetic-output-config', Config);
        }
        await helper.load(
            [fakeConfig, module],
            [
                { id: 'flow', type: 'tab' },
                { id: 'connection', type: 'synthetic-output-config' },
                {
                    id: 'worker',
                    z: 'flow',
                    type: 'azure-' + spec.name,
                    config: 'connection',
                    endpoint: ENDPOINT,
                    ...spec.config,
                    ...config,
                    wires: [['out']],
                },
                { id: 'out', z: 'flow', type: 'helper' },
            ],
        );
        return helper.getNode('worker');
    }
    for (const spec of cases) {
        for (const value of [undefined, null, '', ' \t ']) {
            it(`${spec.name}: ${String(value)} disables output writes without skipping the request`, async function () {
                await load(spec, {
                    [spec.field]: value,
                    [spec.field + 'Type']: 'unused',
                    metadataTarget: value,
                    metadataTargetType: 'unused',
                });
                const result = await trigger(helper, 'worker', 'out', input(), { timeout: 4000 });
                assert.ifError(result.err);
                assert.deepEqual(result.msg, input());
                assert.equal(fixture.calls.length, spec.name === 'document-intelligence' ? 2 : 1);
            });
        }
        for (const scope of ['msg', 'flow', 'global']) {
            it(`${spec.name}: only selected nested ${scope} destinations receive complete results`, async function () {
                const node = await load(spec, {
                    [spec.field]: 'results.value',
                    [spec.field + 'Type']: scope,
                    metadataTarget: spec.metadata ? 'results.metadata' : '',
                    metadataTargetType: scope,
                });
                const result = await trigger(helper, 'worker', 'out', input(), { timeout: 4000 });
                assert.ifError(result.err);
                const output =
                    scope === 'msg' ? result.msg.results : node.context()[scope].get('results');
                assert.ok(output);
                spec.check(output.value);
                if (spec.metadata) spec.checkMeta(output.metadata);
                const { results, ...unchanged } = result.msg;
                assert.deepEqual(unchanged, input());
                if (scope !== 'msg') assert.equal(results, undefined);
            });
        }
        it(`${spec.name}: rejects an invalid active target before authentication or requests`, async function () {
            await load(spec, { [spec.field]: 'result', [spec.field + 'Type']: 'str' });
            const result = await trigger(helper, 'worker', 'out', input());
            assert.equal(result.err.code, 'INVALID_CONFIGURATION');
            assert.equal(fixture.auth, 0);
            assert.deepEqual(fixture.calls, []);
        });
        it(`${spec.name}: an output-store failure is reported normally`, async function () {
            const node = await load(spec, { [spec.field]: 'result' });
            node.setTypedProperty = async () => {
                throw new Error('output store failed');
            };
            const result = await trigger(helper, 'worker', 'out', input(), {
                timeout: 4000,
                settleMs: 30,
            });
            assert.match(result.err.message, /output store failed/);
            assert.deepEqual(result.errMsg, input());
            assert.deepEqual(result.extra, { outputs: 0, errors: 0 });
        });
        if (spec.metadata) {
            it(`${spec.name}: rejects an invalid active metadata type before authentication`, async function () {
                await load(spec, {
                    output: '',
                    metadataTarget: 'details',
                    metadataTargetType: 'str',
                });
                const result = await trigger(helper, 'worker', 'out', input());
                assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                assert.equal(fixture.auth, 0);
                assert.deepEqual(fixture.calls, []);
            });
            it(`${spec.name}: independently routes identical property names in distinct context stores`, async function () {
                helper.settings({
                    contextStorage: {
                        default: 'memory',
                        memory: { module: 'memory' },
                        isolated: { module: 'memory' },
                    },
                });
                const node = await load(spec, {
                    output: '#:(memory)::result',
                    outputType: 'flow',
                    metadataTarget: '#:(isolated)::result',
                    metadataTargetType: 'flow',
                });
                await helper._context.load();
                const result = await trigger(helper, 'worker', 'out', input());
                assert.ifError(result.err);
                spec.check(node.context().flow.get('result', 'memory'));
                spec.checkMeta(node.context().flow.get('result', 'isolated'));
                assert.deepEqual(result.msg, input());
            });
            it(`${spec.name}: allows primary output at the former metadata path when metadata is disabled`, async function () {
                await load(spec, { output: spec.metadata, metadataTarget: '' });
                const result = await trigger(helper, 'worker', 'out', input());
                assert.ifError(result.err);
                spec.check(result.msg[spec.metadata]);
            });
            it(`${spec.name}: metadata works independently of a disabled primary result`, async function () {
                await load(spec, { output: '', metadataTarget: 'details' });
                const result = await trigger(helper, 'worker', 'out', input());
                assert.ifError(result.err);
                spec.checkMeta(result.msg.details);
                const { details, ...unchanged } = result.msg;
                assert.ok(details);
                assert.deepEqual(unchanged, input());
            });
            for (const metadataTarget of ['result', 'result.metadata']) {
                it(`${spec.name}: overlapping metadata ${metadataTarget} fails before requests`, async function () {
                    await load(spec, { output: 'result', metadataTarget });
                    const result = await trigger(helper, 'worker', 'out', input());
                    assert.equal(result.err.code, 'INVALID_CONFIGURATION');
                    assert.equal(fixture.auth, 0);
                    assert.deepEqual(fixture.calls, []);
                });
            }
        }
        for (const phase of spec.metadata ? ['result', 'metadata'] : ['result'])
            for (const reject of [false, true]) {
                it(`${spec.name}: close during ${phase} ${reject ? 'rejection' : 'resolution'} suppresses output/status`, async function () {
                    const node = await load(spec, {
                        [spec.field]: 'result',
                        metadataTarget: spec.metadata ? 'metadata' : '',
                    });
                    const original = node.setTypedProperty.bind(node);
                    let release;
                    node.setTypedProperty = (...args) =>
                        args[0] === phase
                            ? new Promise((resolve, fail) => {
                                  release = () =>
                                      reject ? fail(new Error('late store error')) : resolve();
                              })
                            : original(...args);
                    const sends = [];
                    const done = [];
                    const statuses = [];
                    node.on('call:status', (call) => statuses.push(call.args[0]));
                    const pending = node._inputCallback(
                        input(),
                        (msg) => sends.push(msg),
                        (err) => done.push(err),
                    );
                    await until(() => release);
                    await node.close(false);
                    await delay(10);
                    const count = statuses.length;
                    release();
                    await pending;
                    await delay(10);
                    assert.deepEqual(sends, []);
                    assert.deepEqual(done, [undefined]);
                    assert.equal(statuses.length, count);
                });
            }
    }
    it('Foundry metadata-only routing accepts a response without generated text', async function () {
        const spec = cases.find((item) => item.name === 'foundry-llm');
        await load(spec, { output: '', metadataTarget: 'details' });
        fixture.response = { id: 'tool-only', output: [], status: 'completed' };
        const result = await trigger(helper, 'worker', 'out', input());
        assert.ifError(result.err);
        assert.equal(result.msg.details.response.id, 'tool-only');
        assert.equal(result.msg.payload, 'keep');
    });
    it('Search sync still reports rejected documents when both result targets are disabled', async function () {
        const spec = cases.find((item) => item.name === 'ai-search-sync');
        await load(spec, { output: '', metadataTarget: '' });
        fixture.response = {
            value: [
                {
                    key: 'document-1',
                    status: false,
                    statusCode: 400,
                    errorMessage: 'Rejected fixture',
                },
            ],
        };
        const result = await trigger(helper, 'worker', 'out', input());
        assert.equal(result.err.code, 'DOCUMENT_INDEXING_FAILED');
        assert.equal(result.err.details.failed, 1);
        assert.deepEqual(result.errMsg, input());
    });
});
