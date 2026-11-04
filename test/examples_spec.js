'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const loadModule = require('./helpers/load-module');
const { FakeShareServiceClient } = require('./helpers/fake-share');
const { exampleFiles, readExample, loadExample } = require('./helpers/examples');

helper.init(require.resolve('node-red'));
const json = (value, status = 200, headers = {}) =>
    new Response(JSON.stringify(value), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
    });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const samples = readExample(
    path.join(__dirname, '../examples/ai-search/07 End-to-end create sync query.json'),
);
const sampleProps = samples.find((n) => n.type === 'inject').props;
const schema = JSON.parse(sampleProps.find((p) => p.p === 'indexDefinition').v);
const documents = JSON.parse(sampleProps.find((p) => p.p === 'customers').v);

// These tests execute the shipped Inject/Change/Switch wiring and the actual configuration
// and worker nodes. Only Azure SDK/identity and HTTP boundaries are in-memory fakes.
// They prove request/output contracts, not Azure permissions, model quality or service behavior.
describe('published Azure examples', function () {
    this.timeout(15000);
    let service, requests, sdk, modules, emptyInbox;
    beforeEach(function (done) {
        service = new FakeShareServiceClient();
        service.share('node-red-examples');
        requests = [];
        sdk = [];
        emptyInbox = false;
        const fetch = async (url, init = {}) => {
            const u = new URL(url);
            const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
            requests.push({ url: u, method: init.method || 'GET', body, headers: init.headers });
            if (u.hostname === 'graph.microsoft.com') {
                assert.equal(init.headers.Authorization, 'Bearer example-token');
                if (u.pathname.endsWith('/messages'))
                    return json({
                        value: emptyInbox
                            ? []
                            : [
                                  {
                                      id: 'example-message',
                                      subject: 'Synthetic example',
                                      attachments: [],
                                  },
                              ],
                    });
                if (u.pathname.endsWith('/move')) {
                    assert.equal(body.destinationId, 'archive');
                    return json({ id: 'moved-message', parentFolderId: 'archive' });
                }
                if (u.pathname.endsWith('/sendMail')) {
                    assert.ok(body.message.toRecipients.length > 0);
                    assert.ok(body.message.subject);
                    return new Response(null, { status: 202 });
                }
            }
            if (u.pathname.includes('/documentintelligence/')) {
                assert.equal(init.headers['Ocp-Apim-Subscription-Key'], 'example-api-key');
                if (init.method === 'POST') {
                    assert.ok(
                        Buffer.isBuffer(body)
                            ? body.toString().startsWith('%PDF-')
                            : body.urlSource.startsWith('https://'),
                    );
                    return json({}, 202, {
                        'Operation-Location': u.origin + '/documentintelligence/results/example',
                    });
                }
                return json({
                    status: 'succeeded',
                    analyzeResult: { content: 'Synthetic document', pages: [{ pageNumber: 1 }] },
                });
            }
            if (u.pathname.startsWith('/indexes/') || u.pathname.startsWith("/indexes('")) {
                assert.equal(init.headers['api-key'], 'example-api-key');
                if (init.method === 'PUT') {
                    assert.deepEqual(body.fields, schema.fields);
                    return json(body, 201);
                }
                if (
                    u.pathname.endsWith('/docs/index') ||
                    u.pathname.endsWith('/docs/search.index')
                ) {
                    assert.ok(body.value.length);
                    return json({
                        value: body.value.map((doc) => ({
                            key: doc.id,
                            status: true,
                            statusCode: 200,
                        })),
                    });
                }
                if (u.pathname.endsWith('/docs/search')) {
                    for (const field of (body.searchFields || '').split(',').filter(Boolean)) {
                        assert.equal(
                            schema.fields.find((f) => f.name === field)?.searchable,
                            true,
                            `searchFields may only name searchable fields: ${field}`,
                        );
                    }
                    for (const field of (body.select || '').split(',').filter(Boolean)) {
                        assert.ok(
                            schema.fields.some((f) => f.name === field),
                            `unknown selected field ${field}`,
                        );
                    }
                    return json({ value: [documents[0]], '@odata.count': 1 });
                }
            }
            throw new Error(`Unexpected mock route: ${init.method || 'GET'} ${u.pathname}`);
        };
        const overrides = {
            '@azure/identity': {
                DefaultAzureCredential: class {
                    async getToken() {
                        return { token: 'example-token' };
                    }
                },
            },
            '@azure/storage-file-share': {
                ShareServiceClient: class {
                    constructor(url) {
                        sdk.push(url);
                        return service;
                    }
                },
                StorageSharedKeyCredential: class {},
            },
            openai: {
                OpenAI: class {
                    constructor(options) {
                        sdk.push(options);
                        this.responses = {
                            create: async (body) => {
                                requests.push({ foundry: body });
                                assert.ok(body.model);
                                assert.ok(body.input);
                                return {
                                    id: 'example-response',
                                    model: body.model,
                                    output_text: 'Example answer',
                                };
                            },
                        };
                    }
                },
            },
        };
        modules = fs
            .readdirSync(path.join(__dirname, '../src'))
            .filter((f) => f.endsWith('.js'))
            .map((file) => loadModule(path.join(__dirname, '../src', file), overrides, fetch));
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
    });
    async function load(flow) {
        const credentials = Object.fromEntries(
            flow
                .filter((n) => n.type === 'azure-auth-config')
                .map((n) => [n.id, { apiKey: 'example-api-key', sasToken: 'sv=example' }]),
        );
        return loadExample(flow, modules, credentials);
    }
    for (const file of exampleFiles()) {
        it(path.relative(path.join(__dirname, '../examples'), file), async function () {
            const flow = readExample(file);
            const { click, messages, errors } = await load(flow);
            const watcher = flow.find((n) => n.type === 'azure-directory-watch');
            if (watcher) await delay(150);
            for (const button of flow.filter((n) => n.type === 'inject')) {
                const outputs = await click(button.id, { timeout: 4000 });
                for (const { value, msg } of outputs) {
                    assert.notEqual(value, undefined);
                    if (msg.file?.data && Buffer.isBuffer(msg.file.data)) {
                        assert.equal(
                            msg.file.data.toString(),
                            service.share('node-red-examples').readFile(msg.file.path),
                        );
                    }
                    const result = msg.analysis || msg.result;
                    if (result?.action === 'analyze')
                        assert.equal(result.analysis.analyzeResult.content, 'Synthetic document');
                }
                if (watcher) await delay(2200);
            }
            if (watcher) {
                const events = messages
                    .filter(({ id }) => watcher.wires[0].includes(id))
                    .map(({ value }) => value);
                assert.deepEqual(
                    events.map((event) => event.action),
                    ['add', 'change', 'delete'],
                );
            }
            if (file.includes('Message user')) {
                assert.ok(
                    requests.every((r) =>
                        r.url.pathname.includes('/users/test-mailbox%40example.com/'),
                    ),
                );
            }
            if (file.includes('email-write/04')) {
                const attachment = requests[0].body.message.attachments[0];
                assert.equal(attachment.name, 'hello.txt');
                assert.match(
                    Buffer.from(attachment.contentBytes, 'base64').toString(),
                    /Hello from Node-RED/,
                );
            }
            assert.deepEqual(errors, []);
            assert.ok(
                requests.length || service.requestedShares.length,
                'example actually exercised a service boundary',
            );
        });
    }
    it('read then archive handles an empty Inbox without a move request', async function () {
        emptyInbox = true;
        const flow = readExample(
            path.join(__dirname, '../examples/email-transfer/02 Read newest then archive.json'),
        );
        const { click } = await load(flow);
        const [{ msg }] = await click(flow.find((n) => n.type === 'inject').id);
        assert.equal(msg.emails.count, 0);
        assert.equal(requests.length, 1);
        assert.ok(requests[0].url.pathname.endsWith('/messages'));
    });
});
