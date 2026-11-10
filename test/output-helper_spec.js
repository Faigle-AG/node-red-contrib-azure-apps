'use strict';

const assert = require('node:assert/strict');
const RED = { util: require('@node-red/util').util };
const { targetValue, validateTarget, validateDistinctTargets, writeTarget } =
    require('../src/lib/output')(RED);

describe('output target isolation', function () {
    const pair = (left, right, type = 'msg') => [
        { value: left, type, label: 'Target' },
        { value: right, type, label: 'Metadata target' },
    ];
    for (const [left, right] of [
        ['result', 'result'],
        ['result', 'result.metadata'],
        ['result.text', 'result'],
        ['items[0]', 'items["0"]'],
    ]) {
        it(`rejects overlapping outputs ${left} / ${right}`, function () {
            assert.throws(() => validateDistinctTargets(pair(left, right), {}), {
                code: 'INVALID_CONFIGURATION',
            });
        });
    }
    it('allows sibling paths, distinct scopes, distinct stores and disabled metadata', function () {
        assert.doesNotThrow(() =>
            validateDistinctTargets(pair('result.text', 'result.metadata'), {}),
        );
        assert.doesNotThrow(() =>
            validateDistinctTargets(
                [
                    { value: 'result', type: 'msg' },
                    { value: 'result', type: 'flow' },
                ],
                {},
            ),
        );
        assert.doesNotThrow(() =>
            validateDistinctTargets(pair('#:(a)::result', '#:(b)::result', 'flow'), {}),
        );
        assert.doesNotThrow(() =>
            validateDistinctTargets(
                [
                    { value: 'result', type: 'msg' },
                    { value: '', type: 'unused' },
                ],
                {},
            ),
        );
    });
    it('rejects malformed active paths before any output can be written', function () {
        assert.throws(() => validateDistinctTargets(pair('result[', 'metadata'), {}), {
            code: 'INVALID_CONFIGURATION',
        });
    });
    it('freezes message-dependent indexes before a primary output can change them', async function () {
        const msg = { root: { key: 'metadata' } };
        const targets = validateDistinctTargets(pair('root.key', 'root[msg.root.key]'), msg);
        const node = {
            setTypedProperty: async (key, _type, message, value) =>
                RED.util.setMessageProperty(message, key, value, true),
        };
        await writeTarget(node, targets[0].value, 'msg', msg, 'key');
        await writeTarget(node, targets[1].value, 'msg', msg, { success: true });
        assert.deepEqual(msg, { root: { key: 'key', metadata: { success: true } } });
        assert.throws(() => validateDistinctTargets(pair('root.key', 'root[msg.root.key]'), msg), {
            code: 'INVALID_CONFIGURATION',
        });
    });
    it('rejects unsafe or unresolved context paths before effects', function () {
        assert.throws(() => validateDistinctTargets(pair('__proto__.polluted', 'metadata'), {}), {
            code: 'INVALID_CONFIGURATION',
        });
        assert.throws(
            () =>
                validateDistinctTargets(pair('result[msg.key]', 'metadata', 'flow'), {
                    key: 'answer',
                }),
            { code: 'INVALID_CONFIGURATION' },
        );
    });
    it('recognizes default context store aliases when detecting overlap', function () {
        const scoped = require('../src/lib/output')({
            ...RED,
            settings: { contextStorage: { default: 'disk', disk: { module: 'memory' } } },
        });
        assert.throws(
            () => scoped.validateDistinctTargets(pair('result', '#:(disk)::result', 'flow'), {}),
            { code: 'INVALID_CONFIGURATION' },
        );
        assert.throws(
            () =>
                scoped.validateDistinctTargets(
                    pair('#:(default)::result', '#:(disk)::result', 'global'),
                    {},
                ),
            { code: 'INVALID_CONFIGURATION' },
        );
    });
    it('recognizes the first configured store as default, and unknown-store fallbacks', function () {
        const scoped = require('../src/lib/output')({
            ...RED,
            settings: {
                contextStorage: { disk: { module: 'memory' }, other: { module: 'memory' } },
            },
        });
        assert.throws(
            () => scoped.validateDistinctTargets(pair('result', '#:(disk)::result', 'flow'), {}),
            { code: 'INVALID_CONFIGURATION' },
        );
        assert.throws(
            () =>
                scoped.validateDistinctTargets(
                    pair('#:(unknown)::result', '#:(disk)::result', 'flow'),
                    {},
                ),
            { code: 'INVALID_CONFIGURATION' },
        );
        assert.doesNotThrow(() =>
            scoped.validateDistinctTargets(
                pair('#:(other)::result', '#:(disk)::result', 'flow'),
                {},
            ),
        );
    });
    it('does not query persistent runtime settings when context stores are unconfigured', function () {
        const scoped = require('../src/lib/output')({
            ...RED,
            settings: {
                get() {
                    assert.fail('persistent settings are not configuration');
                },
            },
        });
        assert.doesNotThrow(() => scoped.validateDistinctTargets(pair('result', 'metadata'), {}));
        assert.doesNotThrow(() =>
            scoped.validateDistinctTargets(pair('result', 'metadata', 'flow'), {}),
        );
        assert.throws(
            () => scoped.validateDistinctTargets(pair('#:(unknown)::result', 'result', 'flow'), {}),
            { code: 'INVALID_CONFIGURATION' },
        );
    });
    for (const type of ['flow', 'global']) {
        it(`honors a selected ${type} context store`, async function () {
            const calls = [];
            const node = {
                setTypedProperty: async (key, scope, _msg, value) => {
                    calls.push({ key, scope, value });
                },
            };
            await writeTarget(node, '#:(disk)::results.metadata', type, {}, { success: true });
            assert.deepEqual(calls, [
                { key: '#:(disk)::results.metadata', scope: type, value: { success: true } },
            ]);
        });
    }
    it('propagates named-store write failures', async function () {
        const error = new Error('named store failed');
        const node = {
            setTypedProperty: async () => {
                throw error;
            },
        };
        await assert.rejects(
            writeTarget(node, '#:(disk)::result', 'flow', {}, {}),
            (err) => err === error,
        );
    });
});

describe('optional output helper', function () {
    for (const value of [undefined, null, '', ' \t ']) {
        it(`normalizes ${String(value)} as no target`, function () {
            assert.equal(targetValue(value), '');
            assert.doesNotThrow(() => validateTarget(targetValue(value), 'unused-invalid-type'));
        });
    }
    for (const value of [0, false, {}, []]) {
        it(`rejects a non-string target (${JSON.stringify(value)})`, function () {
            assert.throws(() => validateTarget(targetValue(value), 'msg'), {
                code: 'INVALID_CONFIGURATION',
            });
        });
    }
    it('trims selected paths and rejects a redundant msg. prefix', function () {
        assert.equal(targetValue(' results.file '), 'results.file');
        assert.throws(() => validateTarget('msg.file', 'msg'), { code: 'INVALID_CONFIGURATION' });
    });
    it('rejects unsupported active types before invoking either property helper', async function () {
        const node = {
            getTypedProperty() {
                assert.fail('must not read');
            },
            setTypedProperty() {
                assert.fail('must not write');
            },
        };
        await assert.rejects(writeTarget(node, 'result', 'str', {}, {}), {
            code: 'INVALID_CONFIGURATION',
        });
    });
    it('does not read or write a disabled target', async function () {
        const node = {
            getTypedProperty() {
                assert.fail('must not read');
            },
            setTypedProperty() {
                assert.fail('must not write');
            },
        };
        assert.equal(
            await writeTarget(node, '', 'unused-invalid-type', {}, {}, { merge: true }),
            false,
        );
    });
    it('merges into a nested msg target even when its parent does not exist', async function () {
        const msg = { untouched: true };
        const node = {
            getTypedProperty: async (property, type, message) =>
                RED.util.getMessageProperty(message, property),
            setTypedProperty: async (property, type, message, value) =>
                RED.util.setMessageProperty(message, property, value, true),
        };
        assert.equal(
            await writeTarget(
                node,
                'nested.result',
                'msg',
                msg,
                { success: true },
                { merge: true },
            ),
            true,
        );
        assert.deepEqual(msg, { untouched: true, nested: { result: { success: true } } });
        msg.nested.result.keep = 'existing';
        await writeTarget(node, 'nested.result', 'msg', msg, { action: 'read' }, { merge: true });
        assert.deepEqual(msg.nested.result, { success: true, keep: 'existing', action: 'read' });
    });
    it('does not expand previous strings, arrays or buffers into metadata keys', async function () {
        for (const current of ['old', ['old'], Buffer.from('old')]) {
            let written;
            const node = {
                getTypedProperty: async () => current,
                setTypedProperty: async (_key, _type, _msg, value) => {
                    written = value;
                },
            };
            await writeTarget(node, 'result', 'msg', {}, { success: true }, { merge: true });
            assert.deepEqual(written, { success: true });
        }
    });
    it('does not swallow a getter TypeError as a missing parent', async function () {
        const error = new TypeError('getter failed');
        const msg = {
            get nested() {
                throw error;
            },
        };
        const node = {
            getTypedProperty: async (property, type, message) =>
                RED.util.getMessageProperty(message, property),
            setTypedProperty() {
                assert.fail('must not write');
            },
        };
        await assert.rejects(
            writeTarget(node, 'nested.result', 'msg', msg, {}, { merge: true }),
            (err) => err === error,
        );
    });
    for (const type of ['flow', 'global']) {
        it(`does not swallow ${type} context store failures`, async function () {
            const error = new TypeError('store failed');
            const node = {
                getTypedProperty: async () => {
                    throw error;
                },
                setTypedProperty() {
                    assert.fail('must not write');
                },
            };
            await assert.rejects(
                writeTarget(node, 'nested.result', type, {}, {}, { merge: true }),
                (err) => err === error,
            );
        });
    }
    it('does not write after close during an asynchronous merge lookup', async function () {
        let closing = false;
        const node = {
            getTypedProperty: async () => {
                closing = true;
                return {};
            },
            setTypedProperty() {
                assert.fail('must not write after close');
            },
        };
        assert.equal(
            await writeTarget(
                node,
                'result',
                'flow',
                {},
                {},
                { merge: true, isClosing: () => closing },
            ),
            false,
        );
    });
    it('propagates output store rejection to the node error handler', async function () {
        const error = new Error('write failed');
        const node = {
            setTypedProperty: async () => {
                throw error;
            },
        };
        await assert.rejects(writeTarget(node, 'result', 'global', {}, {}), (err) => err === error);
    });
});
