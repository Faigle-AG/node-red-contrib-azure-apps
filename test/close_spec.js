'use strict';

const assert = require('assert/strict');
const helper = require('node-red-node-test-helper');
const { OpenAI } = require('openai');
const indexNode = require('../src/ai-search-index.js');
const queryNode = require('../src/ai-search-query.js');
const syncNode = require('../src/ai-search-sync.js');
const documentIntelligenceNode = require('../src/document-intelligence.js');
const emailConfigNode = require('../src/email-config.js');
const emailReadNode = require('../src/email-read.js');
const emailTransferNode = require('../src/email-transfer.js');
const emailWriteNode = require('../src/email-write.js');
const foundryNode = require('../src/foundry-llm.js');
const {
    deferred,
    settle,
    fakeFetch,
    strayRequests,
    response,
    fakeAuth,
    holdCalls,
    holdFirst,
    observe,
    closeThen,
    closeAt,
    lateStatuses,
    assertQuiet,
    countAborts,
} = require('./helpers/close');

helper.init(require.resolve('node-red'));

// The AI Search, Document Intelligence, Graph email and Foundry nodes, closed with work in flight,
// against a fake fetch and a fake auth config. Close stops the work at its next step, aborts the
// request in flight through the node's own controller, and the node reports nothing more.

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const serverError = () =>
    response(null, { ok: false, status: 500, text: async () => 'server error' });

// azure-document-intelligence submits, then polls every 2 s for the result.
const waitForPoll = () => delay(2200);
const accepted = () =>
    response(null, {
        status: 202,
        headers: { 'operation-location': 'https://fake.invalid/operations/1' },
    });

const SEARCH = {
    read: 'getValidatedProperty',
    auth: ['apiKey', 'entra'],
    failure: {
        config: { timeoutMs: '1000' },
        waitMs: 1300,
        check: (err) => assert.equal(err.code, 'REQUEST_TIMEOUT'),
    },
    held: ['ok'],
};
const searchConfig = (config) => ({
    endpoint: 'https://search.example.test',
    endpointType: 'str',
    indexName: 'idx',
    indexNameType: 'str',
    output: 'payload',
    outputType: 'msg',
    timeoutMs: '30000',
    ...config,
});

const EMAIL = {
    auth: ['entra'],
    extraNodes: [
        {
            id: 'cfg',
            type: 'azure-email-config',
            auth: 'auth',
            userId: 'user@example.invalid',
            userIdType: 'str',
        },
    ],
    failure: {
        reply: serverError,
        check: (err) => assert.equal(err.message, 'Graph API error 500: server error'),
    },
    held: ['error'],
};

// Per node type: `modules` to load beside the fake auth config, the node `config`, the input
// `msg`, the method its values are read through (`read`), the auth types to read them with
// (`auth`, the first is the default), the answer to its first request (`reply`), the success
// `body` and how many requests a run takes (`requestCount`). `finish` answers the requests until
// the result; `held` lists which response bodies (ok, error) a test holds while closing; `output`
// is false for nodes that write no output, and `outputConfig` changes the config for the output
// write tests; `failure` is a run that fails while the node is open.
const NODES = {
    'azure-ai-search-index': {
        ...SEARCH,
        modules: [indexNode],
        config: searchConfig({ operation: 'get' }),
        reply: () => response({ name: 'idx' }),
        body: { name: 'idx' },
    },
    'azure-ai-search-query': {
        ...SEARCH,
        modules: [queryNode],
        config: searchConfig({ query: 'payload', queryType: 'msg', timeoutMsType: 'num' }),
        msg: () => ({ payload: 'hotel' }),
        reply: () => response({ value: [] }),
        body: { value: [] },
    },
    // One request per batch: two here.
    'azure-ai-search-sync': {
        ...SEARCH,
        modules: [syncNode],
        config: searchConfig({ documents: 'payload', documentsType: 'msg', batchSize: '1' }),
        msg: () => ({ payload: [{ id: '1' }, { id: '2' }] }),
        reply: () => response({ value: [{ key: '1', status: true }] }),
        body: { value: [{ key: '1', status: true }] },
        requestCount: 2,
        outputConfig: { batchSize: '500' },
    },
    'azure-email-read': {
        ...EMAIL,
        modules: [emailConfigNode, emailReadNode],
        config: { config: 'cfg', folderId: 'inbox', limit: 1, output: 'email', outputType: 'msg' },
        reply: () => response({ value: [{ id: 'm1' }] }),
        body: { value: [{ id: 'm1' }] },
        held: ['ok', 'error'],
    },
    'azure-email-transfer': {
        ...EMAIL,
        modules: [emailConfigNode, emailTransferNode],
        config: {
            config: 'cfg',
            messageId: 'm1',
            messageIdType: 'str',
            destinationId: 'archive',
            destinationName: 'Archive',
        },
        reply: () => response({ id: 'm1-moved' }),
        output: false,
    },
    'azure-email-write': {
        ...EMAIL,
        modules: [emailConfigNode, emailWriteNode],
        config: {
            config: 'cfg',
            to: 'to@example.invalid',
            toType: 'str',
            subject: 'Subject',
            subjectType: 'str',
            body: 'Body',
            bodyType: 'str',
            attachments: '',
            attachmentsType: 'str',
        },
        reply: () => response(null, { status: 202 }),
        output: false,
    },
    'azure-document-intelligence': {
        modules: [documentIntelligenceNode],
        config: {
            endpoint: 'https://fake.invalid',
            endpointType: 'str',
            modelId: 'prebuilt-read',
            modelIdType: 'str',
            documentData: 'payload',
            documentDataType: 'msg',
            inputType: 'url',
            output: 'document',
            outputType: 'msg',
        },
        msg: () => ({ payload: 'https://fake.invalid/doc.pdf' }),
        auth: ['entra'],
        reply: accepted,
        body: { status: 'succeeded', analyzeResult: {} },
        requestCount: 2,
        polls: true,
        // Submit, then answer the first poll.
        async finish(fetches, answer = () => response(this.body)) {
            fetches.requests[0].reply.resolve(accepted());
            await settle();
            await waitForPoll();
            fetches.requests[1].reply.resolve(answer());
            await settle();
        },
        held: ['ok'],
        failure: {
            reply: serverError,
            check: (err) => assert.equal(err.message, 'Analyze API error 500: server error'),
        },
    },
    // The real OpenAI SDK calls the fake fetch, so its answers are real Responses.
    'azure-foundry-llm': {
        modules: [foundryNode],
        config: {
            endpoint: 'https://foundry.example.test/openai/v1',
            endpointType: 'str',
            model: 'gpt-test',
            modelType: 'str',
            input: 'payload',
            inputType: 'msg',
            output: 'payload',
            outputType: 'msg',
            outputMode: 'text',
            maxRetries: '0',
            timeoutMs: '',
        },
        msg: () => ({ payload: 'ping' }),
        auth: ['apiKey', 'entra'],
        reply: () =>
            new Response(
                JSON.stringify({
                    id: 'resp_1',
                    object: 'response',
                    model: 'gpt-test',
                    status: 'completed',
                    output: [{ type: 'message', content: [{ type: 'output_text', text: 'pong' }] }],
                    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        held: [],
        failure: {
            config: { timeoutMs: '1000' },
            waitMs: 1500,
            // Today's identity: the SDK timeout error is the cause of a normalized Error.
            check: (err, status) => {
                assert.equal(err.name, 'Error');
                assert.equal(err.code, 'Error');
                assert.equal(err.message, 'Request timed out.');
                assert.equal(err.cause.constructor.name, 'APIConnectionTimeoutError');
                assert.deepEqual(status, { fill: 'red', shape: 'dot', text: 'Error' });
            },
        },
    },
};

// Answers each request as it starts, until the node asks no more.
async function answerAll(fetches, answer) {
    for (let i = 0; i < fetches.requests.length; i += 1) {
        fetches.requests[i].reply.resolve(answer());
        await settle();
    }
}

// Records every SDK responses.create call and passes it on.
function spyCreate() {
    const original = OpenAI.Responses.prototype.create;
    const calls = [];
    OpenAI.Responses.prototype.create = function (body, options) {
        calls.push({ body, options });
        return original.call(this, body, options);
    };
    return { calls, restore: () => (OpenAI.Responses.prototype.create = original) };
}

describe('HTTP and SDK nodes: close during in-flight work', function () {
    this.timeout(10000);
    let fetches;
    let creates;
    let tokens;

    beforeEach(function (done) {
        fetches = fakeFetch();
        creates = spyCreate();
        helper.startServer(done);
    });

    afterEach(function (done) {
        // The fake ends after unload, so close-time work still meets it, never the network.
        helper.unload().then(() => {
            fetches.restore();
            creates.restore();
            helper.stopServer(done);
        });
    });

    async function load(type, { authType = NODES[type].auth[0], config = {} } = {}) {
        const node = NODES[type];
        const auth = fakeAuth();
        tokens = auth.tokens;
        await helper.load(
            [auth.module, ...node.modules],
            [
                { id: 'auth', type: 'azure-auth-config', authType },
                ...(node.extraNodes || []),
                { id: 'n1', type, config: 'auth', ...node.config, ...config, wires: [['out']] },
                { id: 'out', type: 'helper' },
            ],
        );
        return helper.getNode('n1');
    }

    function assertNothingSent() {
        assert.equal(fetches.requests.length, 0);
        assert.equal(creates.calls.length, 0);
    }

    for (const [type, node] of Object.entries(NODES)) {
        const msg = node.msg || (() => ({}));
        const finish = (answer) =>
            node.finish ? node.finish(fetches, answer) : answerAll(fetches, answer || node.reply);
        const pollOrSettle = () => (node.polls ? waitForPoll() : settle());

        describe(type, function () {
            for (const authType of node.auth) {
                it(`closing while its values are read sends no request (${authType})`, async function () {
                    const n1 = await load(type, { authType });
                    const reads = holdFirst(n1, node.read || 'getTypedProperty');
                    n1.receive(msg());
                    await settle();
                    assert.equal(reads.length, 1);
                    const seen = await closeThen(n1, () => reads[0].release());
                    assert.equal(tokens.calls, 0);
                    assertNothingSent();
                    assertQuiet(seen);
                });
            }

            it('a value read rejected after close completes quietly', async function () {
                const n1 = await load(type);
                const reads = holdFirst(n1, node.read || 'getTypedProperty');
                n1.receive(msg());
                await settle();
                const seen = await closeThen(n1, () =>
                    reads[0].reject(new Error('context store failed')),
                );
                assertQuiet(seen);
            });

            it('closing while the Entra token is requested sends no request', async function () {
                const n1 = await load(type, { authType: 'entra' });
                tokens.hold = true;
                n1.receive(msg());
                await settle();
                assert.equal(tokens.held.length, 1);
                const seen = await closeThen(n1, () => tokens.held[0].resolve('fake-token'));
                assertNothingSent();
                assertQuiet(seen);
            });

            it('closing in the same tick as the input sets no later status and sends nothing', async function () {
                const n1 = await load(type);
                const statuses = lateStatuses(n1);
                n1.receive(msg());
                const closed = n1.close();
                statuses.mark();
                const seen = observe(n1);
                await closed;
                await settle();
                assert.deepEqual(statuses.late, []);
                assertNothingSent();
                assert.deepEqual(seen.completions, [undefined]);
                assert.equal(seen.sends, 0);
                assert.deepEqual(seen.errors, []);
            });

            it('close aborts the request in flight and completes quietly', async function () {
                const n1 = await load(type);
                n1.receive(msg());
                await settle();
                assert.equal(fetches.requests.length, 1);
                // The abort settles the request during close, so observe from before it.
                const seen = observe(n1);
                await n1.close();
                await settle();
                assert.equal(fetches.requests[0].options.signal?.aborted, true);
                assertQuiet(seen);
            });

            it('a response that settles at close is not reported', async function () {
                const n1 = await load(type);
                const writes = holdCalls(n1, 'setTypedProperty');
                n1.receive(msg());
                await settle();
                const seen = await closeAt(n1, () =>
                    fetches.requests[0].reply.resolve(node.reply()),
                );
                await pollOrSettle();
                assert.equal(fetches.requests.length, 1);
                assert.equal(writes.length, 0);
                assertQuiet(seen);
            });

            for (const kind of node.held) {
                it(`a${kind === 'ok' ? '' : 'n error'} response body still being read at close is not reported`, async function () {
                    const n1 = await load(type);
                    const writes = holdCalls(n1, 'setTypedProperty');
                    n1.receive(msg());
                    await settle();
                    const body = deferred();
                    await finish(() =>
                        response(null, {
                            ok: kind === 'ok',
                            status: kind === 'ok' ? 200 : 500,
                            json: () => body.promise,
                            text: async () => JSON.stringify(await body.promise),
                        }),
                    );
                    const requested = fetches.requests.length;
                    const seen = await closeThen(n1, () => body.resolve(node.body || {}));
                    assert.equal(fetches.requests.length, requested);
                    assert.equal(writes.length, 0);
                    assertQuiet(seen);
                });
            }

            for (const outcome of node.output === false ? [] : ['resolves', 'rejects']) {
                it(`an output write that ${outcome} after close reports nothing`, async function () {
                    const n1 = await load(type, { config: node.outputConfig });
                    const writes = holdCalls(n1, 'setTypedProperty');
                    n1.receive(msg());
                    await settle();
                    await finish();
                    assert.equal(writes.length, 1);
                    const seen = await closeThen(n1, () =>
                        outcome === 'resolves'
                            ? writes[0].resolve()
                            : writes[0].reject(new Error('context store failed')),
                    );
                    assertQuiet(seen);
                });
            }

            it('two requests in flight are both aborted at close, even if one abort throws', async function () {
                const n1 = await load(type);
                const writes = holdCalls(n1, 'setTypedProperty');
                const warnings = [];
                n1.on('call:warn', (call) => warnings.push(call.args[0]));
                n1.receive(msg());
                n1.receive(msg());
                await settle();
                assert.equal(fetches.requests.length, 2);
                const seen = observe(n1);
                await countAborts(() => n1.close(), { failFirst: true });
                // The first abort threw, so its request is still open; answer it after close.
                fetches.requests[0].reply.resolve(node.reply());
                await pollOrSettle();
                assert.deepEqual(
                    fetches.requests.map((request) => request.options.signal?.aborted),
                    [false, true],
                );
                assert.equal(warnings.length, 1);
                assert.equal(writes.length, 0);
                assertQuiet(seen, 2);
            });

            // Controls: these pass before and after close handling was added.

            it('a run that finishes before close sends its result and is not aborted at close', async function () {
                const n1 = await load(type);
                const seen = observe(n1);
                n1.receive(msg());
                await settle();
                await finish();
                assert.equal(seen.sends, 1);
                assert.deepEqual(seen.completions, [undefined]);
                assert.equal(fetches.requests.length, node.requestCount || 1);
                assert.equal(await countAborts(() => n1.close()), 0);
            });

            it('a failure while open keeps its error and a red status', async function () {
                const { config, reply, waitMs = 0, check } = node.failure;
                const n1 = await load(type, { config });
                const seen = observe(n1);
                n1.receive(msg());
                await settle();
                if (reply) fetches.requests[0].reply.resolve(reply());
                await delay(waitMs);
                await settle();
                assert.equal(seen.completions.length, 1);
                check(seen.completions[0], seen.statuses.at(-1));
                assert.equal(seen.statuses.at(-1).fill, 'red');
                assert.equal(seen.sends, 0);
            });
        });
    }

    describe('azure-document-intelligence submit and poll', function () {
        const type = 'azure-document-intelligence';

        async function submitted(options) {
            const n1 = await load(type, options);
            n1.receive(NODES[type].msg());
            await settle();
            assert.equal(fetches.requests.length, 1);
            fetches.requests[0].reply.resolve(accepted());
            await settle();
            return n1;
        }

        it('API-key submission uses no token lookup and aborts quietly on close', async function () {
            const n1 = await load(type, { authType: 'apiKey' });
            n1.receive(NODES[type].msg());
            await settle();
            assert.equal(tokens.calls, 0);
            const { headers, signal } = fetches.requests[0].options;
            assert.equal(headers['Ocp-Apim-Subscription-Key'], 'test-api-key');
            assert.equal(headers.Authorization, undefined);
            const seen = observe(n1);
            await n1.close();
            await settle();
            assert.equal(signal.aborted, true);
            assertQuiet(seen);
        });

        it('closing between polls ends the wait at once and sends no further poll', async function () {
            const n1 = await submitted();
            const seen = observe(n1);
            await n1.close();
            await settle();
            assert.deepEqual(seen.completions, [undefined]);
            await waitForPoll();
            assert.equal(fetches.requests.length, 1);
            assertQuiet(seen);
        });

        it('closing during the poll wait sends no poll, even if the abort throws', async function () {
            const n1 = await submitted();
            const warnings = [];
            n1.on('call:warn', (call) => warnings.push(call.args[0]));
            const seen = observe(n1);
            await countAborts(() => n1.close(), { failFirst: true });
            // The abort threw, so the wait was not cut short; let it run out.
            await waitForPoll();
            assert.equal(fetches.requests.length, 1);
            assert.equal(warnings.length, 1);
            assertQuiet(seen);
        });

        it('close aborts the poll in flight and completes quietly', async function () {
            const n1 = await submitted();
            await waitForPoll();
            assert.equal(fetches.requests.length, 2);
            const seen = observe(n1);
            await n1.close();
            await settle();
            assert.equal(fetches.requests[1].options.signal?.aborted, true);
            assertQuiet(seen);
        });
    });

    // Fixture check: work that outlives its fixture, like a poll timer left by code that ignores
    // close, is refused rather than sent or given to a later test's fake.
    it('fetch fence: a request from work that outlived its fixture is refused', async function () {
        const old = fakeFetch();
        const later = deferred();
        setTimeout(
            () => later.resolve(fetch('https://fake.invalid/stale').catch((err) => err)),
            30,
        );
        old.restore();
        const current = fakeFetch();
        const err = await later.promise;
        assert.match(err.message, /outside an active test fixture/);
        assert.equal(old.requests.length, 0);
        assert.equal(current.requests.length, 0);
        // Remove only this check's own entry; any other stray still fails the run at the end.
        const index = strayRequests.indexOf('https://fake.invalid/stale');
        assert.notEqual(index, -1);
        strayRequests.splice(index, 1);
        current.restore();
    });
});
