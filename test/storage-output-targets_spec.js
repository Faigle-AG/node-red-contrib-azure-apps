'use strict';

const assert = require('node:assert/strict');
const helper = require('node-red-node-test-helper');
const {
    FakeShareServiceClient,
    loadOnFakeShare,
    FAKE_SAS_SIGNATURE,
    FAKE_BEARER_TOKEN,
} = require('./helpers/fake-share');
const { trigger, delay } = require('./helpers/harness');

helper.init(require.resolve('node-red'));
const cases = [
    [
        'file-read',
        'target',
        { source: 'in.txt', actionRead: true, actionStat: true, actionExists: true },
        (value) => {
            assert.equal(value.data.toString(), 'input');
            assert.equal(value.exists, true);
            assert.equal(value.stats.size, 5);
        },
    ],
    [
        'file-write',
        'output',
        { target: 'out.txt', data: 'written', dataType: 'str' },
        (value) => {
            assert.equal(value.action, 'write');
            assert.equal(value.success, true);
        },
    ],
    [
        'file-transfer',
        'target',
        { action: 'copy', source: 'in.txt', destination: 'out.txt' },
        (value) => {
            assert.equal(value.action, 'copy');
            assert.equal(value.success, true);
        },
    ],
    [
        'file-transfer',
        'target',
        { action: 'delete', source: 'in.txt' },
        (value) => {
            assert.equal(value.deleted, true);
            assert.equal(value.success, true);
        },
    ],
    [
        'file-transfer',
        'target',
        { action: 'copy', source: 'in.txt', destination: 'in.txt' },
        (value) => {
            assert.equal(value.action, 'copy');
            assert.equal(value.success, true);
        },
    ],
    [
        'directory-action',
        'property',
        { action: 'create', source: 'created' },
        (value) => {
            assert.equal(value.action, 'create');
            assert.equal(value.success, true);
            assert.equal(value.path, 'created');
        },
    ],
    [
        'directory-action',
        'property',
        { action: 'delete', source: 'dir' },
        (value) => {
            assert.equal(value.action, 'delete');
            assert.equal(value.success, true);
            assert.equal(value.deleted, true);
        },
    ],
    [
        'directory-action',
        'property',
        { action: 'list', source: 'dir' },
        (value) => {
            assert.equal(value.action, 'list');
            assert.equal(value.success, true);
            assert.equal(value.contents.length, 1);
        },
    ],
    [
        'directory-transfer',
        'target',
        { action: 'copy', source: 'dir', destination: 'copy' },
        (value) => {
            assert.equal(value.action, 'copy');
            assert.equal(value.success, true);
            assert.equal(value.copied.files, 1);
        },
    ],
    [
        'directory-transfer',
        'target',
        { action: 'copy', source: 'dir', destination: 'dir' },
        (value) => {
            assert.equal(value.action, 'copy');
            assert.equal(value.success, true);
            assert.equal(value.source, 'dir');
            assert.equal(value.destination, 'dir');
            assert.equal(value.filetype, 'directory');
        },
    ],
];
const input = () => ({
    _msgid: 'synthetic-storage',
    payload: 'keep',
    file: { custom: 'incoming' },
});
async function until(condition) {
    for (let count = 0; count < 200 && !condition(); count++) await delay(5);
    assert.ok(condition(), 'expected asynchronous checkpoint');
}

describe('findings: optional Azure storage result targets', function () {
    this.timeout(10000);
    let service;
    let share;
    beforeEach(function (done) {
        service = new FakeShareServiceClient();
        share = service.share('share').addFile('in.txt', 'input').addFile('dir/child.txt', 'child');
        helper.startServer(done);
    });
    afterEach(async function () {
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
    });
    function effect(name, config) {
        if (name === 'directory-transfer' && config.source === config.destination) {
            assert.equal(
                service.requestedShares.length,
                0,
                'same-path transfer needs no storage I/O',
            );
            assert.deepEqual(share.calls, []);
            assert.equal(share.readFile('dir/child.txt'), 'child');
            return;
        }
        assert.equal(service.requestedShares.length, 1, 'the selected operation still runs');
        if (name === 'file-write') assert.equal(share.readFile('out.txt'), 'written');
        if (name === 'file-transfer' && config.action === 'delete')
            assert.equal(share.files.has('in.txt'), false);
        if (name === 'directory-action' && config.action === 'create')
            assert.ok(share.dirs.has('created'));
        if (name === 'directory-action' && config.action === 'delete')
            assert.equal(share.dirs.has('dir'), false);
        if (name === 'directory-transfer') assert.equal(share.readFile('copy/child.txt'), 'child');
    }
    for (const [name, field, config, check] of cases) {
        const title =
            name +
            ' ' +
            (config.action || 'default') +
            (config.destination === config.source ? ' same path' : '');
        const module = require('../src/' + name);
        const load = (value, type = 'msg') =>
            loadOnFakeShare(helper, service, [module], {
                type: 'azure-' + name,
                ...config,
                [field]: value,
                [field + 'Type']: type,
            });
        for (const value of [undefined, null, '', ' \t ']) {
            it(`${title}: ${String(value)} suppresses result writes only`, async function () {
                await load(value, 'unused');
                const result = await trigger(helper, 'n1', 'out', input());
                assert.ifError(result.err);
                assert.deepEqual(result.msg, input());
                effect(name, config);
            });
        }
        for (const scope of ['msg', 'flow', 'global']) {
            it(`${title}: routes the complete result to nested ${scope} without copying unrelated msg.file`, async function () {
                await load('results.operation', scope);
                const result = await trigger(helper, 'n1', 'out', input());
                assert.ifError(result.err);
                const node = helper.getNode('n1');
                const value =
                    scope === 'msg'
                        ? result.msg.results?.operation
                        : node.context()[scope].get('results.operation');
                assert.ok(value && typeof value === 'object', 'complete result object');
                check(value);
                assert.equal(value.custom, undefined);
                assert.doesNotMatch(
                    JSON.stringify(value),
                    new RegExp(FAKE_SAS_SIGNATURE + '|' + FAKE_BEARER_TOKEN),
                );
                const { results, ...unchanged } = result.msg;
                assert.deepEqual(unchanged, input());
                if (scope !== 'msg') assert.equal(results, undefined);
                effect(name, config);
            });
        }
        it(`${title}: rejects unsupported active target types before acquiring storage`, async function () {
            await load('result', 'str');
            const result = await trigger(helper, 'n1', 'out', input());
            assert.equal(result.err.code, 'INVALID_CONFIGURATION');
            assert.deepEqual(service.requestedShares, []);
            assert.deepEqual(share.calls, []);
        });
        for (const phase of ['lookup', 'write'])
            for (const reject of [false, true]) {
                it(`${title}: close during output ${phase} ${reject ? 'rejection' : 'resolution'} stays quiet`, async function () {
                    await load('results.operation');
                    const node = helper.getNode('n1');
                    const method = phase === 'lookup' ? 'getTypedProperty' : 'setTypedProperty';
                    const original = node[method].bind(node);
                    let release;
                    node[method] = (...args) =>
                        args[0] === 'results.operation'
                            ? new Promise((resolve, fail) => {
                                  release = () =>
                                      reject ? fail(new Error('late store failure')) : resolve();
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
    it('defaults Azure file reads to a 16 MiB maximum before downloading', async function () {
        share.setFileProperties('in.txt', { contentLength: 16 * 1024 * 1024 + 1 });
        await loadOnFakeShare(helper, service, [require('../src/file-read')], {
            type: 'azure-file-read',
            source: 'in.txt',
            actionRead: true,
            target: 'file',
        });
        const result = await trigger(helper, 'n1', 'out', input());
        assert.equal(result.err.code, 'FILE_TOO_LARGE');
        assert.ok(!share.calls.some((call) => call.method === 'downloadToBuffer'));
    });
});
