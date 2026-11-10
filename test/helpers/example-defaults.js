'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const defaultsByType = new Map();
for (const file of Object.values(require(path.join(root, 'package.json'))['node-red'].nodes)) {
    const html = fs.readFileSync(path.join(root, file.replace(/\.js$/, '.html')), 'utf8');
    vm.runInNewContext(html.match(/<script type="text\/javascript">([\s\S]*?)<\/script>/)[1], {
        RED: {
            validators: new Proxy({}, { get: () => () => () => true }),
            nodes: {
                registerType: (type, definition) => defaultsByType.set(type, definition.defaults),
            },
        },
    });
}

function numericDefaults(node) {
    const defaults = defaultsByType.get(node.type) || {};
    return Object.entries(defaults).filter(([key, spec]) => {
        if (typeof spec.value !== 'number') return false;
        const typeField = defaults[key + 'Type'];
        // A dynamic reference is not a missing numeric literal (e.g. Search Query Timeout).
        return !typeField || !node[key + 'Type'] || node[key + 'Type'] === typeField.value;
    });
}

function assertExampleDefaults(flow) {
    for (const node of flow) {
        for (const [key] of numericDefaults(node)) {
            assert.ok(
                Object.hasOwn(node, key),
                `${node.type}.${key}: export the numeric setting explicitly so import does not fail validation`,
            );
        }
    }
}
module.exports = { numericDefaults, assertExampleDefaults };
