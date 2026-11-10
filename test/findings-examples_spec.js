'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../examples');
const packageName = require('../package.json').name;
const layouts = require('./fixtures/example-layout.json');
const targets = {
    _template_: ['exampleOut'],
    'file-read': ['target'],
    'file-write': ['output'],
    'file-transfer': ['target'],
    'directory-action': ['property'],
    'directory-transfer': ['target'],
    'directory-watch': ['target'],
    docling: ['target', 'metadataTarget'],
    ollama: ['outputProperty'],
    'openai-v1-compatible': ['output', 'metadataTarget'],
    'database-sql-query': ['output'],
    'azure-file-read': ['target'],
    'azure-file-write': ['output'],
    'azure-file-transfer': ['target'],
    'azure-directory-action': ['property'],
    'azure-directory-transfer': ['target'],
    'azure-directory-watch': ['target'],
    'azure-email-read': ['output'],
    'azure-email-write': ['target'],
    'azure-email-transfer': ['target'],
    'azure-document-intelligence': ['output'],
    'azure-foundry-llm': ['output', 'metadataTarget'],
    'azure-ai-search-index': ['output', 'metadataTarget'],
    'azure-ai-search-query': ['output', 'metadataTarget'],
    'azure-ai-search-sync': ['output', 'metadataTarget'],
};
function files(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const file = path.join(dir, entry.name);
        return entry.isDirectory() ? files(file) : file.endsWith('.json') ? [file] : [];
    });
}

// Widths are measured from real editor imports, not estimated from label length. A label change
// requires remeasurement. Browser checks additionally verify the actual rendered dimensions.
function assertLayout(file, flow) {
    const layout = layouts[path.relative(root, file).split(path.sep).join('/')];
    assert.ok(layout, 'every example has a measured layout contract');
    const tabs = flow.filter((n) => n.type === 'tab');
    assert.equal(tabs.length, 0, 'examples must import into the selected tab, not create one');
    for (const node of flow)
        assert.equal(Object.hasOwn(node, 'z'), false, 'exports must not bind nodes to a workspace');
    const nodes = flow.filter((n) => Number.isFinite(n.x));
    assert.deepEqual(nodes.map((n) => n.id).sort(), Object.keys(layout.nodes).sort());
    const bounds = new Map();
    for (const n of nodes) {
        const spec = layout.nodes[n.id];
        assert.equal(n.type, spec.type);
        assert.equal(n.name, spec.name, 'remeasure changed labels');
        assert.equal(
            n.x - spec.width / 2,
            layout.columns[spec.column],
            `${n.name}: aligned left edge`,
        );
        assert.ok(Number.isInteger(n.y) && n.y >= 40);
        bounds.set(n.id, {
            left: n.x - spec.width / 2,
            right: n.x + spec.width / 2,
            top: n.y - spec.height / 2,
            bottom: n.y + spec.height / 2,
        });
    }
    for (let i = 0; i < nodes.length; i++)
        for (let j = i + 1; j < nodes.length; j++) {
            const a = bounds.get(nodes[i].id),
                b = bounds.get(nodes[j].id);
            assert.ok(
                a.right + 8 <= b.left ||
                    b.right + 8 <= a.left ||
                    a.bottom + 8 <= b.top ||
                    b.bottom + 8 <= a.top,
                'node rectangles must not overlap',
            );
        }
    for (const n of nodes)
        for (const id of (n.wires || []).flat())
            assert.ok(
                bounds.get(id).left - bounds.get(n.id).right >= 20,
                'forward wires have clearance',
            );
}

describe('findings: explicit example outputs, prerequisites and edge-aligned layouts', function () {
    for (const file of files(root)) {
        it(path.relative(root, file), function () {
            const flow = JSON.parse(fs.readFileSync(file, 'utf8'));
            assertLayout(file, flow);
            require('./helpers/example-defaults').assertExampleDefaults(flow);
            const heading = flow.find((node) => node.type === 'comment');
            const number = path.basename(file).match(/^(\d{2})[- ]/)?.[1];
            if (number) assert.match(heading.name, new RegExp('^' + number + ' '));
            for (const node of flow) {
                assert.notEqual(node.type, 'file', 'use the documented file-package helper');
                assert.notEqual(node.type, 'file-delete', 'deletion is a file-transfer action');
                for (const field of targets[node.type] || []) {
                    assert.equal(typeof node[field], 'string', `${node.type}.${field} is explicit`);
                    assert.ok(
                        ['msg', 'flow', 'global'].includes(node[field + 'Type']),
                        `${field} scope`,
                    );
                }
                if (
                    ['file-write', 'file-transfer'].includes(node.type) &&
                    packageName !== '@faigle/node-red-contrib-file'
                ) {
                    assert.ok(
                        flow.some(
                            (n) =>
                                n.type === 'comment' &&
                                n.info.includes('@faigle/node-red-contrib-file'),
                        ),
                        'document the file-package prerequisite',
                    );
                }
            }
        });
    }
    if (packageName === '@faigle/node-red-contrib-directory') {
        it('ships 03 Watch directories with file additions/deletions below the root', function () {
            const flow = JSON.parse(
                fs.readFileSync(
                    path.join(root, 'directory-watch/03 Watch directories.json'),
                    'utf8',
                ),
            );
            const watcher = flow.find((n) => n.type === 'directory-watch');
            const write = flow.find((n) => n.type === 'file-write');
            const remove = flow.find((n) => n.type === 'file-transfer' && n.action === 'delete');
            assert.ok(watcher.filterFiles && watcher.depth >= 1);
            assert.ok(write.target.startsWith(watcher.source + '/nested/'));
            assert.equal(remove.source, write.target);
            assert.ok(flow.some((n) => n.type === 'inject' && n.wires.flat().includes(write.id)));
            assert.ok(flow.some((n) => n.type === 'inject' && n.wires.flat().includes(remove.id)));
        });
    }
});
