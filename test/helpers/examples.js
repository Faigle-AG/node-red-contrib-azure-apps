'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const helper = require('node-red-node-test-helper');
const { util } = require('@node-red/util');

function exampleFiles(dir = path.join(__dirname, '../../examples')) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(dir, entry.name);
        return entry.isDirectory() ? exampleFiles(file) : file.endsWith('.json') ? [file] : [];
    });
}

function readExample(file, workDir) {
    const text = fs.readFileSync(file, 'utf8');
    return JSON.parse(workDir ? text.replaceAll('./node-red-examples', workDir) : text);
}

// Keep the real Inject/Change/Function nodes and all wiring. Only replace Debug with an
// observable sink; callers mock external service boundaries, never the node under test.
async function loadExample(flow, modules, credentials) {
    const sinks = flow.filter((node) => node.type === 'debug');
    const messages = [];
    const errors = [];
    const runtime = flow
        .filter((node) => node.type !== 'comment')
        .map((node) => ({
            ...node,
            ...(node.type === 'debug' ? { type: 'helper' } : {}),
            ...(node.x !== undefined && !node.z ? { z: 'example-tab' } : {}),
        }));
    if (!runtime.some((node) => node.type === 'tab')) {
        runtime.unshift({ id: 'example-tab', type: 'tab' });
    }
    await helper.load(
        [
            require('@node-red/nodes/core/common/20-inject.js'),
            require('@node-red/nodes/core/function/15-change.js'),
            require('@node-red/nodes/core/function/10-function.js'),
            require('@node-red/nodes/core/function/10-switch.js'),
            require('@node-red/nodes/core/function/89-delay.js'),
            require('@node-red/nodes/core/storage/10-file.js'),
            ...modules,
        ],
        runtime,
        credentials,
    );
    for (const node of runtime) {
        const instance = helper.getNode(node.id);
        if (instance) instance.on('call:error', (call) => errors.push(call.args[0]));
    }
    for (const sink of sinks) {
        helper.getNode(sink.id).on('input', (msg) =>
            messages.push({
                id: sink.id,
                msg,
                value: sink.complete === 'true' ? msg : util.getMessageProperty(msg, sink.complete),
            }),
        );
    }
    async function click(id, { count = 1, timeout = 2500 } = {}) {
        const start = messages.length;
        helper.getNode(id).receive({});
        const end = Date.now() + timeout;
        while (messages.length < start + count && !errors.length && Date.now() < end) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.deepEqual(errors, [], 'example must not report runtime errors');
        assert.ok(messages.length >= start + count, `Inject ${id} must reach Debug`);
        const result = messages.slice(start);
        for (const output of result)
            assert.notEqual(output.value, undefined, 'Debug property exists');
        return result;
    }
    return { messages, errors, click };
}

module.exports = { exampleFiles, readExample, loadExample };
