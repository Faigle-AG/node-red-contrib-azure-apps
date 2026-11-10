'use strict';

const assert = require('node:assert/strict');
const helper = require('node-red-node-test-helper');
const watch = require('../src/directory-watch');
const { FakeShareServiceClient, loadOnFakeShare } = require('./helpers/fake-share');
const { delay } = require('./helpers/harness');

helper.init(require.resolve('node-red'));
async function until(condition) {
    for (let count = 0; count < 200 && !condition(); count++) await delay(5);
    assert.ok(condition(), 'expected asynchronous checkpoint');
}

describe('findings: Azure watcher output routing', function () {
    this.timeout(5000);
    let service;
    let gate;
    beforeEach(function (done) {
        service = new FakeShareServiceClient();
        const share = service.share('share').addFile('watch/a.txt', 'a');
        gate = share.gateOnce('listFilesAndDirectories', 'watch');
        helper.startServer(done);
    });
    afterEach(async function () {
        gate.release();
        await helper.unload();
        await new Promise((resolve) => helper.stopServer(resolve));
    });
    async function load(config) {
        await loadOnFakeShare(helper, service, [watch], {
            type: 'azure-directory-watch',
            source: 'watch',
            pollInterval: 60000,
            awaitWriteFinish: false,
            ignoreInitial: false,
            ...config,
        });
        const messages = [];
        helper.getNode('out').on('input', (msg) => messages.push(msg));
        return { node: helper.getNode('n1'), messages };
    }
    for (const target of [undefined, null, '', ' \t ']) {
        it(`${String(target)} emits a trigger with no result writes`, async function () {
            const { node, messages } = await load({ target, targetType: 'unused' });
            node.setTypedProperty = async () => assert.fail('must not write a disabled target');
            gate.release();
            await until(() => messages.length === 1);
            assert.deepEqual(
                Object.keys(messages[0]).filter((key) => key !== '_msgid'),
                [],
            );
        });
    }
    for (const scope of ['msg', 'flow', 'global']) {
        it(`writes a complete event only to nested ${scope}`, async function () {
            const { node, messages } = await load({ target: 'events.file', targetType: scope });
            gate.release();
            await until(() => messages.length === 1);
            const value =
                scope === 'msg'
                    ? messages[0].events.file
                    : node.context()[scope].get('events.file');
            assert.equal(value.action, 'add');
            assert.equal(value.path, 'watch/a.txt');
            assert.equal(value.filetype, 'file');
            assert.equal(messages[0].file, undefined);
            if (scope !== 'msg') assert.equal(messages[0].events, undefined);
        });
    }
    it('rejects an active unsupported target before acquiring the share', async function () {
        await load({ target: 'result', targetType: 'str' });
        const errors = helper
            .log()
            .args.map(([entry]) => entry)
            .filter((entry) => entry.id === 'n1' && entry.level === helper.log().ERROR);
        assert.equal(errors.length, 1);
        assert.equal(errors[0].msg.code, 'INVALID_CONFIGURATION');
        assert.deepEqual(service.requestedShares, []);
    });
    it('preserves a configured zero stability threshold', async function () {
        const { node, messages } = await load({
            target: '',
            awaitWriteFinish: true,
            stabilityThreshold: 0,
        });
        assert.equal(node.stabilityThreshold, 0);
        gate.release();
        await until(() => messages.length === 1);
    });
    for (const reject of [false, true]) {
        it(`close suppresses a late output-store ${reject ? 'rejection' : 'resolution'}`, async function () {
            const { node, messages } = await load({ target: 'events.file' });
            let release;
            node.setTypedProperty = () =>
                new Promise((resolve, fail) => {
                    release = () => (reject ? fail(new Error('late store error')) : resolve());
                });
            const statuses = [];
            node.on('call:status', (call) => statuses.push(call.args[0]));
            gate.release();
            await until(() => release);
            await node.close(false);
            await delay(10);
            const count = statuses.length;
            release();
            await delay(20);
            assert.deepEqual(messages, []);
            assert.equal(statuses.length, count);
        });
    }
});
