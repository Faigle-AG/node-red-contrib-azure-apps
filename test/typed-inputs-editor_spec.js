'use strict';

const assert = require('assert/strict');
const path = require('path');
const { SRC, loadEditor } = require('./helpers/editor');

// What each Azure editor offers: per typed field, the offered types in order (the custom
// ai-search-query entries by their type ID, plus their options or validator), the selected default
// type, the type-field binding and the saved defaults, and that no other typed inputs exist.

const VALUE = ['msg', 'flow', 'global', 'str', 'jsonata', 'env'];
const TARGET = ['msg', 'flow', 'global'];
const WATCHED = ['flow', 'global', 'str', 'jsonata', 'env'];
const field = (types, type, value) => ({ types, type, value });

// Per editor file: the node type and, per field, the offered types, the default type (selected
// and saved) and the saved value.
const EDITORS = {
    'ai-search-index.html': [
        'azure-ai-search-index',
        {
            endpoint: field(VALUE, 'str', ''),
            indexName: field(VALUE, 'str', ''),
            metadataTarget: field(TARGET, 'msg', 'azureSearchIndex'),
            definition: field(
                ['msg', 'flow', 'global', 'str', 'json', 'jsonata', 'env'],
                'msg',
                'payload',
            ),
            output: field(TARGET, 'msg', 'payload'),
        },
    ],
    'ai-search-query.html': [
        'azure-ai-search-query',
        {
            endpoint: field(VALUE, 'str', ''),
            indexName: field(VALUE, 'str', ''),
            query: field(VALUE, 'msg', 'payload'),
            metadataTarget: field(TARGET, 'msg', 'azureSearch'),
            additionalParameters: field(
                ['msg', 'flow', 'global', 'json', 'jsonata', 'env'],
                'json',
                '{}',
            ),
            output: field(TARGET, 'msg', 'payload'),
            searchFields: field(VALUE, 'str', ''),
            select: field(VALUE, 'str', ''),
            filter: field(VALUE, 'str', ''),
            semanticConfiguration: field(VALUE, 'str', ''),
            querySyntax: field(VALUE, 'str', 'simple'),
            searchMode: field(VALUE, 'str', 'any'),
            outputMode: field(VALUE, 'str', 'documents'),
            top: field(['msg', 'flow', 'global', 'num', 'jsonata', 'env'], 'num', 10),
            skip: field(['msg', 'flow', 'global', 'num', 'jsonata', 'env'], 'num', ''),
            timeoutMs: field(['msg', 'flow', 'global', 'num', 'jsonata', 'env'], 'num', 30000),
            count: field(['msg', 'flow', 'global', 'bool', 'jsonata', 'env'], 'bool', false),
            enableLogging: field(
                ['msg', 'flow', 'global', 'bool', 'jsonata', 'env'],
                'bool',
                false,
            ),
        },
    ],
    'ai-search-sync.html': [
        'azure-ai-search-sync',
        {
            endpoint: field(VALUE, 'str', ''),
            indexName: field(VALUE, 'str', ''),
            documents: field(['msg', 'flow', 'global', 'json', 'jsonata', 'env'], 'msg', 'payload'),
            metadataTarget: field(TARGET, 'msg', 'azureSearchSync'),
            output: field(TARGET, 'msg', 'payload'),
        },
    ],
    'directory-action.html': [
        'azure-directory-action',
        {
            shareName: field(VALUE, 'str', ''),
            source: field(VALUE, 'str', ''),
            property: field(TARGET, 'msg', 'file'),
        },
    ],
    'directory-transfer.html': [
        'azure-directory-transfer',
        {
            target: field(TARGET, 'msg', 'file'),
            shareName: field(VALUE, 'str', ''),
            source: field(VALUE, 'str', ''),
            destination: field(VALUE, 'str', ''),
        },
    ],
    'directory-watch.html': [
        'azure-directory-watch',
        {
            shareName: field(WATCHED, 'str', ''),
            source: field(WATCHED, 'str', ''),
            target: field(TARGET, 'msg', 'file'),
            ignoredFiles: field(['re'], 're', ''),
        },
    ],
    'document-intelligence.html': [
        'azure-document-intelligence',
        {
            endpoint: field(VALUE, 'str', ''),
            modelId: field(VALUE, 'str', 'prebuilt-document'),
            documentData: field(VALUE, 'msg', 'payload'),
            output: field(TARGET, 'msg', 'analysis'),
        },
    ],
    'email-config.html': ['azure-email-config', { userId: field(VALUE, 'str', '') }],
    'email-read.html': ['azure-email-read', { output: field(TARGET, 'msg', 'emails') }],
    'email-transfer.html': [
        'azure-email-transfer',
        {
            messageId: field(VALUE, 'msg', 'email.messageId'),
            target: field(TARGET, 'msg', 'email'),
        },
    ],
    'email-write.html': [
        'azure-email-write',
        {
            to: field(
                ['msg', 'flow', 'global', 'str', 'json', 'jsonata', 'env'],
                'msg',
                'email.to',
            ),
            subject: field(VALUE, 'msg', 'email.subject'),
            body: field(VALUE, 'msg', 'email.body'),
            target: field(TARGET, 'msg', 'email'),
            attachments: field(
                ['msg', 'flow', 'global', 'json', 'jsonata'],
                'msg',
                'email.attachments',
            ),
        },
    ],
    'file-config.html': ['azure-file-config', { serviceUrl: field(['str', 'env'], 'str', '') }],
    'file-read.html': [
        'azure-file-read',
        {
            shareName: field(VALUE, 'str', ''),
            source: field(VALUE, 'str', ''),
            target: field(TARGET, 'msg', 'file'),
        },
    ],
    'file-transfer.html': [
        'azure-file-transfer',
        {
            target: field(TARGET, 'msg', 'file'),
            shareName: field(VALUE, 'str', ''),
            source: field(VALUE, 'str', ''),
            destination: field(VALUE, 'str', ''),
        },
    ],
    'file-write.html': [
        'azure-file-write',
        {
            output: field(TARGET, 'msg', 'file'),
            shareName: field(VALUE, 'str', ''),
            target: field(VALUE, 'str', ''),
            data: field(
                ['msg', 'flow', 'global', 'str', 'json', 'bin', 'jsonata', 'env'],
                'msg',
                'file.data',
            ),
        },
    ],
    'foundry-llm.html': [
        'azure-foundry-llm',
        {
            endpoint: field(VALUE, 'str', ''),
            model: field(VALUE, 'str', ''),
            instructions: field(VALUE, 'str', ''),
            metadataTarget: field(TARGET, 'msg', 'foundry'),
            input: field(
                ['msg', 'flow', 'global', 'str', 'json', 'jsonata', 'env'],
                'msg',
                'payload',
            ),
            output: field(TARGET, 'msg', 'payload'),
        },
    ],
};

// The custom ai-search-query entries: choice options, or a validator, on their own type.
const QUERY_CHOICES = {
    querySyntax: [
        ['simple', 'Simple'],
        ['full', 'Full Lucene'],
        ['semantic', 'Semantic'],
    ],
    searchMode: [
        ['any', 'Any term'],
        ['all', 'All terms'],
    ],
    outputMode: [
        ['documents', 'Documents only'],
        ['response', 'Complete response object'],
    ],
};
// Per integer field: values its number entry accepts and values it rejects.
const QUERY_VALIDATED = {
    top: [
        ['', '1', 1, ' 2 '],
        ['0', '1.5', 'x', -1],
    ],
    skip: [
        ['', '0', 0, '7'],
        ['-1', '0.5', 'x'],
    ],
    timeoutMs: [
        ['1000', 30000],
        ['', '999', '1000.5', 'x'],
    ],
};

// The registered definition, the editor html and every typedInput oneditprepare creates, by field.
function loadTyped(file, nodeType) {
    const { html, definitions, prepare } = loadEditor(file);
    return { html, definition: definitions.get(nodeType), inputs: prepare(nodeType).typedInputs };
}

describe('typed inputs: Azure editors', function () {
    it('covers all 70 typed fields of the 16 nodes', function () {
        const fields = Object.values(EDITORS).flatMap(([, f]) => Object.keys(f));
        assert.equal(Object.keys(EDITORS).length, 16);
        assert.equal(fields.length, 70);
    });

    for (const [file, [nodeType, fields]] of Object.entries(EDITORS)) {
        describe(nodeType, function () {
            const { html, definition, inputs } = loadTyped(file, nodeType);
            const prefix = nodeType.endsWith('-config') ? 'node-config-input' : 'node-input';

            it('creates exactly the expected typed inputs', function () {
                assert.deepEqual(Object.keys(inputs).sort(), Object.keys(fields).sort());
            });

            for (const [name, expected] of Object.entries(fields)) {
                it(`${name}: offered types, default type, type field and saved defaults`, function () {
                    assert.deepEqual(inputs[name].types, expected.types);
                    assert.equal(inputs[name].default, expected.type);
                    assert.equal(inputs[name].typeField, `#${prefix}-${name}Type`);
                    assert.match(html, new RegExp(`id="${prefix}-${name}Type"`));
                    assert.ok(expected.types.includes(expected.type));
                    assert.equal(definition.defaults[name].value, expected.value);
                    assert.equal(definition.defaults[`${name}Type`].value, expected.type);
                });
            }
        });
    }

    describe('runtime parity', function () {
        // Each runtime's list, by field, equals its editor's offer. The User ID is offered by the
        // email configuration, which owns its list, and checked by the three email nodes.
        for (const [file, [nodeType, fields]] of Object.entries(EDITORS)) {
            it(`${nodeType}: the runtime allows exactly the offered types`, function () {
                const { TYPES } = require(path.join(SRC, file.replace(/\.html$/, '.js')));
                assert.deepEqual(Object.keys(TYPES).sort(), Object.keys(fields).sort());
                for (const [name, expected] of Object.entries(fields)) {
                    assert.deepEqual([...TYPES[name]].sort(), [...expected.types].sort(), name);
                }
            });
        }
    });

    describe('azure-ai-search-query custom entries', function () {
        const { inputs } = loadTyped('ai-search-query.html', 'azure-ai-search-query');
        const custom = (name, type) =>
            Array.from(inputs[name].options.types).find(
                (t) => typeof t === 'object' && t.value === type,
            );

        for (const [name, choices] of Object.entries(QUERY_CHOICES)) {
            it(`${name}: its str entry offers exactly the choices`, function () {
                assert.deepEqual(
                    Array.from(custom(name, 'str').options, (o) => [o.value, o.label]),
                    choices,
                );
            });
        }

        for (const [name, [valid, invalid]] of Object.entries(QUERY_VALIDATED)) {
            it(`${name}: its num entry validates as before`, function () {
                const { validate } = custom(name, 'num');
                for (const v of valid)
                    assert.equal(validate(v), true, `accepts ${JSON.stringify(v)}`);
                for (const v of invalid)
                    assert.equal(validate(v), false, `rejects ${JSON.stringify(v)}`);
            });
        }
    });
});
