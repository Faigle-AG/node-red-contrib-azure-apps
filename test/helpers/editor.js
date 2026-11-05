'use strict';

// Runs an editor's <script type="text/javascript"> blocks against a minimal RED and a recording
// jQuery stub, so tests can read the registered definitions and what oneditprepare sets up.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '../../src');
const EDITOR_FILES = fs
    .readdirSync(SRC)
    .filter((file) => file.endsWith('.html'))
    .sort();

// A callable that returns another such callable for any property access or call.
const anything = () =>
    new Proxy(function () {}, { get: () => anything(), apply: () => anything() });

const savedDefaults = (definition) =>
    Object.fromEntries(Object.entries(definition.defaults).map(([key, spec]) => [key, spec.value]));

function loadEditor(file) {
    const html = fs.readFileSync(path.join(SRC, file), 'utf8');
    const definitions = new Map();
    let calls;
    // $(selector) reads as an empty, unchecked element and records typedInput() and toggle().
    const element = (selector) =>
        new Proxy(function () {}, {
            get(target, prop) {
                if (prop === 'selector') return selector;
                if (prop === 'length') return 0;
                if (prop === 'val') return (...args) => (args.length ? element(selector) : '');
                if (prop === 'prop' || prop === 'is') return () => false;
                if (prop === 'typedInput' || prop === 'toggle') {
                    return (...args) => {
                        if (calls) (calls[prop][selector] ||= []).push(args);
                        return element(selector);
                    };
                }
                return () => element(selector);
            },
            apply: () => element(selector),
        });
    const RED = {
        nodes: {
            registerType: (type, definition) => definitions.set(type, definition),
            getNode: () => null,
        },
        validators: anything(),
        settings: anything(),
        editor: { getEditStack: () => [] },
        _: (key) => key,
    };
    for (const [, source] of html.matchAll(/<script type="text\/javascript">([\s\S]*?)<\/script>/g))
        vm.runInNewContext(source, { RED, $: (selector) => element(String(selector)), console });

    // Runs oneditprepare of `type` on `values` (default: its saved defaults) and returns the
    // recorded calls by method and selector. `typedInputs` maps each field to the options of its
    // typedInput, with `types` (type IDs) and `typeField` copied out of the editor's realm.
    function prepare(type, values) {
        const definition = definitions.get(type);
        calls = { typedInput: {}, toggle: {} };
        definition.oneditprepare.call(values || savedDefaults(definition));
        const typedInputs = {};
        for (const [selector, list] of Object.entries(calls.typedInput)) {
            const options = list
                .map(([arg]) => arg)
                .findLast((arg) => arg && typeof arg === 'object');
            if (!options) continue;
            typedInputs[selector.replace(/^#node-(config-)?input-/, '')] = {
                options,
                types: Array.from(options.types, (t) => (typeof t === 'string' ? t : t.value)),
                default: options.default,
                typeField: options.typeField && options.typeField.selector,
            };
        }
        const result = { ...calls, typedInputs };
        calls = undefined;
        return result;
    }

    return { html, definitions, prepare };
}

module.exports = { SRC, EDITOR_FILES, anything, savedDefaults, loadEditor };
