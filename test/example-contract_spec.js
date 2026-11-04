'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { util } = require('@node-red/util');
const { exampleFiles, readExample } = require('./helpers/examples');

function definitions() {
    const result = new Map();
    let inputs;
    const element = (selector) =>
        new Proxy(function () {}, {
            get(target, key) {
                if (key === 'selector') return selector;
                if (key === 'length') return 0;
                if (key === 'val') return (...args) => (args.length ? element(selector) : '');
                if (key === 'prop' || key === 'is') return () => false;
                if (key === 'typedInput')
                    return (options) => {
                        if (options && typeof options === 'object') {
                            const field = selector.replace(/^#node-(config-)?input-/, '');
                            inputs[field] = {
                                types: Array.from(options.types, (t) =>
                                    typeof t === 'string' ? t : t.value,
                                ),
                                typeField: options.typeField.selector.replace(
                                    /^#node-(config-)?input-/,
                                    '',
                                ),
                            };
                        }
                        return element(selector);
                    };
                return () => element(selector);
            },
            apply: () => element(selector),
        });
    const RED = {
        nodes: {
            registerType: (type, definition) => result.set(type, { definition }),
            getNode: () => null,
        },
        validators: new Proxy({}, { get: () => () => () => true }),
        editor: { getEditStack: () => [] },
        _: (key) => key,
    };
    for (const file of fs
        .readdirSync(path.join(__dirname, '../src'))
        .filter((f) => f.endsWith('.html'))) {
        const html = fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
        for (const [, script] of html.matchAll(
            /<script type="text\/javascript">([\s\S]*?)<\/script>/g,
        )) {
            vm.runInNewContext(script, {
                RED,
                $: (selector) => element(String(selector)),
                console,
            });
        }
        for (const [type, record] of result) {
            if (record.html) continue;
            record.html = html;
            inputs = {};
            const defaults = Object.fromEntries(
                Object.entries(record.definition.defaults).map(([k, v]) => [k, v.value]),
            );
            if (record.definition.oneditprepare) record.definition.oneditprepare.call(defaults);
            record.inputs = inputs;
            record.type = type;
        }
    }
    return result;
}

const editors = definitions();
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
    for (const [type, { definition, html, inputs }] of editors) {
        it(`${type}: shared editor structure and real type fields`, function () {
            const script = html.indexOf('<script type="text/javascript">');
            const css = html.indexOf('<link');
            const template = html.indexOf('<script type="text/html"');
            const help = html.indexOf('<script type="text/markdown"');
            assert.ok(script >= 0 && script < css && css < template && template < help);
            assert.match(html, /resources\/@faigle\/node-red-runtime-utils\/editor\.css/);
            assert.match(html, /class="faigle-node-editor"/);
            assert.match(html, /<fieldset[^>]*class="[^"]*\bnode-red-fieldset\b[^"]*"/);
            assert.match(
                html,
                /<!-- @formatter:off -->\s*<!-- prettier-ignore -->\s*<script type="text\/markdown"/,
            );
            if (definition.category === 'config') assert.equal(definition.color, undefined);
            for (const [field, input] of Object.entries(inputs)) {
                assert.ok(definition.defaults[field], `${type}.${field} saved value`);
                assert.ok(definition.defaults[input.typeField], `${type}.${field} saved type`);
                assert.match(html, new RegExp(`id="node-(?:config-)?input-${input.typeField}"`));
                assert.ok(input.types.includes(definition.defaults[input.typeField].value));
            }
        });
    }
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
