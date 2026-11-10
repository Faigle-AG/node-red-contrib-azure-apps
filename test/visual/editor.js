'use strict';
/* global RED, $, document, HTMLElement */

const { expect } = require('./fixtures');
const slug = (value) =>
    String(value)
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^-|-$/g, '') || 'empty';

async function importExample(page, flow) {
    expect(
        flow.some((node) => node.type === 'tab'),
        'examples must not create tabs',
    ).toBe(false);
    expect(
        flow.some((node) => Object.hasOwn(node, 'z')),
        'no exported workspace bindings',
    ).toBe(false);
    const canvas = flow.filter((node) => Number.isFinite(node.x));
    expect(canvas.length, 'nonempty example canvas').toBeGreaterThan(0);
    const before = await page.evaluate(() => {
        const tabs = [];
        RED.nodes.eachWorkspace((tab) => tabs.push(tab.id));
        return { active: RED.workspaces.active(), tabs: tabs.sort() };
    });
    await page.evaluate(() => RED.actions.invoke('core:show-import-dialog'));
    await page.locator('#red-ui-clipboard-dialog-import-text').fill(JSON.stringify(flow));
    // Node-RED validates pasted JSON on keyup, not the DOM input event alone.
    await page.locator('#red-ui-clipboard-dialog-import-text').press('End');
    // Isolation comes from the disposable editor fixture, not from exported flow tabs.
    await page.locator('#red-ui-clipboard-dialog-import-opt-current').click();
    await page.locator('#red-ui-clipboard-dialog-ok').click();
    await expect(page.locator('#red-ui-clipboard-dialog-import-text')).toBeHidden();
    await page.evaluate(() => RED.view.redraw(true));
    // Redraw is asynchronous. Wait for real dimensions before placing or fitting nodes.
    await page.waitForFunction(
        (ids) =>
            ids.every((id) => {
                const node = RED.nodes.node(id);
                return node && !node.resize && Number.isFinite(node.w) && Number.isFinite(node.h);
            }),
        canvas.map((node) => node.id),
    );
    if (await page.evaluate(() => RED.view.state() === RED.state.IMPORT_DRAGGING)) {
        await page.locator('#red-ui-workspace-chart').click({ position: { x: 300, y: 160 } });
    }
    await page.waitForFunction(() => RED.view.state() !== RED.state.IMPORT_DRAGGING);
    const after = await page.evaluate(
        (ids) => {
            const tabs = [];
            RED.nodes.eachWorkspace((tab) => tabs.push(tab.id));
            return {
                active: RED.workspaces.active(),
                tabs: tabs.sort(),
                nodes: ids.map((id) => {
                    const node = RED.nodes.node(id);
                    return { x: node.x, y: node.y, z: node.z };
                }),
            };
        },
        canvas.map((node) => node.id),
    );
    expect({ active: after.active, tabs: after.tabs }, 'import stays in the selected tab').toEqual(
        before,
    );
    // Placement may translate the entire selection, but must not change its relative layout.
    const dx = after.nodes[0].x - canvas[0].x;
    const dy = after.nodes[0].y - canvas[0].y;
    for (const [index, node] of after.nodes.entries()) {
        expect(node.z).toBe(before.active);
        expect(node.x - canvas[index].x, 'horizontal layout preserved').toBeCloseTo(dx, 6);
        expect(node.y - canvas[index].y, 'vertical layout preserved').toBeCloseTo(dy, 6);
    }
    await page.evaluate(() => RED.actions.invoke('core:zoom-fit'));
}

async function seedNode(page, type, referenceVariant) {
    return page.evaluate(
        ({ type, referenceVariant }) => {
            let count = 0;
            const create = (type) => {
                const def = RED.nodes.getType(type);
                if (!def) throw new Error(`Missing registered node: ${type}`);
                const node = {
                    id: `visual-${++count}`,
                    type,
                    _def: def,
                    x: 320,
                    y: 180,
                    z: RED.workspaces.active(),
                    wires: [],
                    users: [],
                    credentials: {},
                };
                for (const [key, field] of Object.entries(def.defaults || {})) {
                    node[key] =
                        field.value === undefined ? '' : JSON.parse(JSON.stringify(field.value));
                    if (field.type && RED.nodes.getType(field.type)?.category === 'config') {
                        node[key] = create(field.type).id;
                    }
                }
                if (def.category === 'config') node.name = `Visual ${type}`;
                RED.nodes.add(node);
                return node;
            };
            const node = create(type);
            if (referenceVariant)
                Object.assign(
                    RED.nodes.node(node[referenceVariant.field]),
                    referenceVariant.values,
                );
            return node.id;
        },
        { type, referenceVariant },
    );
}

async function openDialog(page, id) {
    await page.evaluate((id) => {
        const node = RED.nodes.node(id);
        if (!node) throw new Error(`Missing imported node ${id}`);
        if (node._def.category === 'config') RED.editor.editConfig('', node.type, node.id);
        else RED.editor.edit(node);
    }, id);
    await expect(page.locator('.red-ui-tray .faigle-node-editor')).toBeVisible();
    // Wait for Node-RED's tray animation and oneditprepare, not merely the outer shell.
    await page.waitForFunction(() => !$('.red-ui-tray').is(':animated'));
    await expect(
        page.locator('.faigle-node-editor input, .faigle-node-editor select').first(),
    ).toBeAttached();
}

async function closeDialog(page, save = false) {
    const suffix = save ? 'ok' : 'cancel';
    await page
        .locator(`#node-dialog-${suffix}:visible, #node-config-dialog-${suffix}:visible`)
        .click();
    await expect(page.locator('.red-ui-tray .faigle-node-editor')).toHaveCount(0);
}

async function photograph(page, testInfo, name, canvas = false) {
    const original = page.viewportSize();
    if (!canvas) {
        const height = await page.locator('.faigle-node-editor').evaluate((el) => el.scrollHeight);
        expect(height, 'dialog height is bounded for full-form capture').toBeLessThan(5500);
        await page.setViewportSize({
            width: original.width,
            height: Math.max(original.height, height + 280),
        });
    }
    await page.mouse.move(0, 0);
    await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    const target = page.locator(canvas ? '#red-ui-workspace-chart' : '.red-ui-tray').last();
    const filename = `${slug(name)}.png`;
    const canvasStyle = canvas
        ? await page.addStyleTag({ content: '#red-ui-sidebar { visibility: hidden !important; }' })
        : null;
    await page.waitForFunction(
        () => $('.red-ui-tray:animated, .red-ui-typedInput-options:animated').length === 0,
    );
    const image = await target.screenshot({ animations: 'disabled', caret: 'hide' });
    await testInfo.attach(filename, { body: image, contentType: 'image/png' });
    expect(image).toMatchSnapshot(filename, { maxDiffPixels: 0 });
    if (canvasStyle) await canvasStyle.evaluate((el) => el.remove());
    if (!canvas) await page.setViewportSize(original);
}

// Read the live widgets rather than duplicating dropdown/type inventories in the tests.
async function controls(page) {
    return page.locator('.faigle-node-editor').evaluate((root) => {
        const result = [];
        const radioNames = new Set();
        for (const el of root.querySelectorAll('input, select, textarea, button')) {
            const $el = $(el);
            if (el.type === 'radio' && el.name) {
                if (radioNames.has(el.name)) continue;
                radioNames.add(el.name);
                const radios = Array.from(root.querySelectorAll('input[type="radio"]')).filter(
                    (r) => r.name === el.name,
                );
                result.push({
                    id: el.name,
                    kind: 'radio',
                    visible: $el.is(':visible'),
                    values: radios.map((r) => r.value),
                });
                continue;
            }
            if (!/^node-(?:config-)?input-/.test(el.id)) continue;
            const widget = $el.data('nodered-typedInput');
            if (widget) {
                result.push({
                    id: el.id,
                    kind: 'typed',
                    visible: widget.uiSelect.is(':visible') && !widget.disabled(),
                    values: widget.typeList.flatMap((type) => {
                        const options =
                            Array.isArray(type.options) && !type.hasValue ? type.options : [];
                        return options.length
                            ? options.map((v) => ({
                                  type: type.value,
                                  value: typeof v === 'string' ? v : v.value,
                              }))
                            : [{ type: type.value }];
                    }),
                });
            } else if (el.type === 'hidden') {
                // Type fields, selected radio values and folder display names are UI backing fields.
                continue;
            } else if (el.tagName === 'SELECT') {
                const values = Array.from(el.options)
                    .filter((o) => !o.disabled && o.value !== '_ADD_')
                    .map((o) => o.value);
                result.push({
                    id: el.id,
                    kind: 'select',
                    visible: $el.is(':visible') && !el.disabled,
                    multiple: el.multiple,
                    values: el.multiple ? [...values.map((v) => [v]), [], values] : values,
                });
            } else if (el.type === 'checkbox') {
                result.push({
                    id: el.id,
                    kind: 'checkbox',
                    visible: $el.is(':visible') && !el.disabled,
                    values: [true, false],
                });
            } else if (el.tagName === 'BUTTON' || ['button', 'submit'].includes(el.type)) {
                // Node-RED's config lookup buttons are tested through their own config-node suites.
                if (el.id.includes('lookup-')) continue;
                result.push({
                    id: el.id,
                    kind: 'button',
                    visible: $el.is(':visible') && !el.disabled,
                    values: ['click'],
                });
            } else {
                result.push({
                    id: el.id,
                    kind: el.type === 'password' ? 'password' : 'text',
                    visible: $el.is(':visible') && !el.disabled,
                    numeric: el.type === 'number',
                    min: el.min,
                    max: el.max,
                    values: [null],
                });
            }
        }
        return result;
    });
}

function sample(control, type) {
    if (['msg', 'flow', 'global'].includes(type)) return 'visual.value';
    if (type === 'json') return '{"visual":true}';
    if (type === 'jsonata') return 'payload & " visual"';
    if (type === 'env') return 'VISUAL_EXAMPLE_VALUE';
    if (type === 'bin') return '[86,73,83]';
    if (type === 're') return '^ignored\\.';
    if (type === 'num' || control.numeric)
        return String(
            Math.min(Number(control.max || 65535), Math.max(Number(control.min || 0), 1000)),
        );
    if (type === 'bool') return 'true';
    if (/endpoint|host|serviceUrl|baseUrl/i.test(control.id)) return 'https://example.invalid';
    if (/userId/i.test(control.id)) return 'visual@example.invalid';
    if (/statement/i.test(control.id)) return 'SELECT 1';
    return 'visual-example';
}

async function apply(page, action) {
    const { control, value } = action;
    const input = page.locator(`[id="${control.id}"]`);
    if (control.kind === 'typed') {
        // Read metadata only; changes below use real clicks and keyboard input.
        const widgetId = await input.evaluate((el) => {
            const widget = $(el).data('nodered-typedInput');
            widget.uiSelect.attr('data-visual-control', el.id);
            return el.id;
        });
        const widget = page.locator(`[data-visual-control="${widgetId}"]`);
        const current = await input.evaluate((el) => $(el).typedInput('type'));
        if (current !== value.type) {
            await widget.locator('.red-ui-typedInput-type-select').click();
            await page
                .locator(`.red-ui-typedInput-options:visible > a[value="${value.type}"]`)
                .click();
        }
        const text = value.value === undefined ? sample(control, value.type) : value.value;
        const entry = widget.locator('.red-ui-typedInput-input');
        if (await entry.isVisible()) {
            await entry.fill(text);
            await entry.press('Tab');
        } else {
            await widget.locator('.red-ui-typedInput-option-trigger').click();
            await page.locator(`.red-ui-typedInput-options:visible > a[value="${text}"]`).click();
        }
        expect(await input.evaluate((el) => $(el).typedInput('type'))).toBe(value.type);
        expect(await input.evaluate((el) => $(el).typedInput('value'))).toBe(text);
    } else if (control.kind === 'checkbox') {
        await input.setChecked(value);
        expect(await input.isChecked()).toBe(value);
    } else if (control.kind === 'select') {
        await input.selectOption(value);
        if (control.multiple)
            expect(
                await input.evaluate((el) => Array.from(el.selectedOptions, (o) => o.value)),
            ).toEqual(value);
        else expect(await input.inputValue()).toBe(value);
    } else if (control.kind === 'radio') {
        await page.locator(`input[name="${control.id}"][value="${value}"]`).check();
    } else if (control.kind === 'button') {
        await input.click();
        await expect(input).toBeEnabled();
    } else {
        await input.fill(
            control.kind === 'password' ? 'visual-dummy-not-a-secret' : sample(control),
        );
        await input.press('Tab');
    }
}

async function valueOf(page, control) {
    return page.evaluate((control) => {
        if (control.kind === 'radio') return $(`input[name="${control.id}"]:checked`).val();
        const el = $(`[id="${control.id}"]`);
        if (control.kind === 'typed') return [el.typedInput('type'), el.typedInput('value')];
        if (control.kind === 'checkbox') return el.prop('checked');
        return el.val();
    }, control);
}

module.exports = {
    slug,
    importExample,
    seedNode,
    openDialog,
    closeDialog,
    photograph,
    controls,
    apply,
    valueOf,
};
