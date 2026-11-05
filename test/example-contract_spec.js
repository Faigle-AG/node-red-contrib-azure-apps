'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { util } = require('@node-red/util');
const { exampleFiles, readExample } = require('./helpers/examples');
const { EDITOR_FILES, loadEditor } = require('./helpers/editor');

// Every registered editor by type: its definition and the typed inputs its oneditprepare creates,
// with the saved type field by name.
const editors = new Map();
for (const file of EDITOR_FILES) {
    const { definitions, prepare } = loadEditor(file);
    for (const [type, definition] of definitions) {
        const inputs = {};
        if (definition.oneditprepare) {
            for (const [field, input] of Object.entries(prepare(type).typedInputs)) {
                inputs[field] = {
                    types: input.types,
                    typeField: input.typeField.replace(/^#node-(config-)?input-/, ''),
                };
            }
        }
        editors.set(type, { definition, inputs });
    }
}

const core = new Set([
    'inject',
    'debug',
    'comment',
    'change',
    'function',
    'switch',
    'file',
    'file in',
    'catch',
    'status',
    'delay',
    'tab',
]);

describe('example import and editor contracts', function () {
    const examples = exampleFiles();
    it('ships examples for every worker node', function () {
        assert.ok(examples.length > 0);
        const used = new Set(
            examples.flatMap((file) => readExample(file).map((node) => node.type)),
        );
        for (const [type, { definition }] of editors) {
            if (definition.category !== 'config')
                assert.ok(used.has(type), `missing example for ${type}`);
        }
    });
    const allIds = new Set();
    for (const file of examples) {
        it(path.relative(path.join(__dirname, '../examples'), file), function () {
            const flow = readExample(file);
            const ids = new Map(flow.map((node) => [node.id, node]));
            assert.equal(ids.size, flow.length, 'IDs are unique within a flow');
            assert.ok(
                flow.some((node) => node.type === 'comment' && node.info),
                'setup instructions are in the flow',
            );
            assert.ok(
                flow.some((node) => node.type === 'debug' && node.active),
                'visible result',
            );
            for (const node of flow) {
                assert.ok(!allIds.has(node.id), `ID collides with another example: ${node.id}`);
                allIds.add(node.id);
                assert.ok(
                    core.has(node.type) || editors.has(node.type),
                    `unknown node: ${node.type}`,
                );
                assert.ok(!node.disabled && !node.d, 'example is not silently disabled');
                if (node.z) assert.equal(ids.get(node.z)?.type, 'tab');
                for (const outputs of node.wires || [])
                    for (const id of outputs) {
                        assert.ok(ids.has(id), `dangling wire: ${id}`);
                    }
                if (node.type === 'inject') {
                    assert.equal(node.once, false, 'manual activation');
                    assert.ok(!node.repeat && !node.crontab, 'no automatic repetition');
                    for (const prop of node.props || []) {
                        const value = prop.v === undefined ? node[prop.p] : prop.v;
                        const type = prop.vt || node[prop.p + 'Type'];
                        if (type === 'json') assert.doesNotThrow(() => JSON.parse(value));
                        if (type === 'jsonata')
                            assert.doesNotThrow(() => util.prepareJSONataExpression(value, {}));
                    }
                }
                const record = editors.get(node.type);
                if (!record) continue;
                for (const [field, spec] of Object.entries(record.definition.defaults)) {
                    if (editors.has(spec.type)) {
                        assert.equal(
                            ids.get(node[field])?.type,
                            spec.type,
                            `${node.type}.${field} configuration reference`,
                        );
                    }
                }
                for (const [field, { types, typeField }] of Object.entries(record.inputs)) {
                    const type = node[typeField] || record.definition.defaults[typeField].value;
                    assert.ok(types.includes(type), `${node.type}.${field}: unsupported ${type}`);
                    const value = node[field];
                    if (value === '' || value === undefined) continue;
                    if (['msg', 'flow', 'global'].includes(type)) {
                        assert.ok(
                            !String(value).startsWith(type + '.'),
                            'typed property must not repeat its scope',
                        );
                    }
                    if (type === 'json') assert.doesNotThrow(() => JSON.parse(value));
                    if (type === 'jsonata')
                        assert.doesNotThrow(() => util.prepareJSONataExpression(value, {}));
                }
            }
        });
    }
});
