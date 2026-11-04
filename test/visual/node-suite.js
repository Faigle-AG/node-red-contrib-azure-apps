'use strict';
/* global RED */

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('./fixtures');
const {
    slug,
    importExample,
    seedNode,
    openDialog,
    closeDialog,
    photograph,
    controls,
    apply,
    valueOf,
} = require('./editor');
const root = path.resolve(__dirname, '../..');

function exampleFiles(directory = path.join(root, 'examples')) {
    return fs
        .readdirSync(directory, { withFileTypes: true })
        .flatMap((entry) => {
            const file = path.join(directory, entry.name);
            return entry.isDirectory()
                ? exampleFiles(file)
                : entry.name.endsWith('.json')
                  ? [file]
                  : [];
        })
        .sort();
}

async function exerciseSettings(page, type, testInfo, referenceVariant) {
    const id = await seedNode(page, type, referenceVariant);
    const baseline = await page.evaluate((id) => {
        const node = RED.nodes.node(id);
        return Object.fromEntries(Object.keys(node._def.defaults).map((key) => [key, node[key]]));
    }, id);
    await openDialog(page, id);
    await photograph(page, testInfo, 'settings-default');
    const inventory = new Map();
    const queue = [];
    const scheduled = new Set();
    const variants = new Map();
    const covered = [];
    async function discover(activation) {
        for (const control of await controls(page)) {
            inventory.set(control.id, control);
            const key = JSON.stringify([control.id, control.kind, control.values]);
            if (control.visible && !scheduled.has(key)) {
                scheduled.add(key);
                const variant = variants.get(control.id) || 0;
                variants.set(control.id, variant + 1);
                queue.push({ control, activation, variant });
            }
        }
    }
    await discover([]);
    await closeDialog(page);
    for (let index = 0; index < queue.length; index++) {
        expect(index, 'bounded control exploration').toBeLessThan(100);
        const { control, activation, variant } = queue[index];
        await page.evaluate(({ id, baseline }) => Object.assign(RED.nodes.node(id), baseline), {
            id,
            baseline,
        });
        await openDialog(page, id);
        for (const action of activation) await apply(page, action);
        expect(control.values.length, `${control.id} has selectable values`).toBeGreaterThan(0);
        for (const [number, value] of control.values.entries()) {
            const action = { control, value };
            await test.step(`${control.id}: ${JSON.stringify(value)}`, async () => {
                await apply(page, action);
                await discover([...activation, action]);
                const label =
                    control.kind === 'typed'
                        ? `${value.type}-${value.value ?? 'value'}`
                        : (value ?? 'value');
                const field = `${control.id}${variant ? `-variant-${variant}` : ''}`;
                await photograph(page, testInfo, `settings-${field}-${number}-${slug(label)}`);
            });
        }
        // Save/reopen the representative final choice; runtime deployment is forbidden.
        if (!['button', 'password'].includes(control.kind)) {
            const expected = await valueOf(page, control);
            await closeDialog(page, true);
            await openDialog(page, id);
            expect(await valueOf(page, control), `${control.id} survives Done / reopen`).toEqual(
                expected,
            );
        }
        await closeDialog(page);
        covered.push({
            field: control.id,
            kind: control.kind,
            values: control.values,
            activation,
            variant,
        });
    }
    await testInfo.attach('settings-coverage', {
        body: JSON.stringify({ type, controls: covered }, null, 2),
        contentType: 'application/json',
    });
    expect(covered.length, 'nonempty settings coverage').toBeGreaterThan(0);
    expect(
        [...inventory.keys()].filter((id) => !covered.some((control) => control.field === id)),
        'unreachable controls need an explicit visibility scenario',
    ).toEqual([]);
}

function defineNodeSuite(type, register, options = {}) {
    test.describe(type, () => {
        const examples = exampleFiles()
            .map((file) => ({ file, flow: JSON.parse(fs.readFileSync(file, 'utf8')) }))
            .filter(({ flow }) => flow.some((node) => node.type === type));
        register('every editor setting and visibility branch', async ({ editor }, testInfo) => {
            await exerciseSettings(editor, type, testInfo);
        });
        for (const variant of options.referenceVariants || []) {
            register(`configuration dependency: ${variant.name}`, async ({ editor }, testInfo) => {
                const id = await seedNode(editor, type, variant);
                await openDialog(editor, id);
                await photograph(editor, testInfo, `dependency-${variant.name}`);
                for (const selector of variant.hidden || [])
                    await expect(editor.locator(selector)).toBeHidden();
                await closeDialog(editor);
            });
        }
        for (const { file, flow } of examples) {
            const relative = path.relative(path.join(root, 'examples'), file);
            register(`example: ${relative}`, async ({ editor }, testInfo) => {
                await importExample(editor, flow);
                await photograph(editor, testInfo, `${relative}-canvas`, true);
                const matching = flow.filter((node) => node.type === type);
                expect(matching.length).toBeGreaterThan(0);
                for (const [index, node] of matching.entries()) {
                    await openDialog(editor, node.id);
                    await photograph(editor, testInfo, `${relative}-node-${index + 1}`);
                    await closeDialog(editor);
                }
            });
        }
        register('server rejects deploy and inject requests', async ({ request, editorURL }) => {
            for (const endpoint of ['/flows', '/flows/state', '/inject/visual-node', '/nodes']) {
                const response = await request.post(`${editorURL}${endpoint}`, {
                    data: { flows: [] },
                });
                expect(response.status()).toBe(403);
            }
            const response = await request.get(`${editorURL}/flows`);
            const body = await response.json();
            expect(Array.isArray(body) ? body : body.flows).toEqual([]);
        });
    });
}

module.exports = { defineNodeSuite, exampleFiles };
