'use strict';

const TYPES = ['msg', 'flow', 'global'];

function targetValue(value) {
    if (value === undefined || value === null) return '';
    return typeof value === 'string' ? value.trim() : value;
}

function configurationError(message) {
    return Object.assign(new Error(message), { code: 'INVALID_CONFIGURATION' });
}

function validateTarget(value, type, label = 'Target') {
    if (value === '') return;
    if (typeof value !== 'string' || !TYPES.includes(type)) {
        throw configurationError(`${label} must be a msg, flow or global property`);
    }
    if (type === 'msg' && value.startsWith('msg.')) {
        throw configurationError(`${label} must not include the msg. prefix`);
    }
}

module.exports = function (RED) {
    // A primary result and its separately selected metadata must never overwrite one another.
    function validateDistinctTargets(targets, msg) {
        const active = [];
        const resolved = [];
        for (const { value, type, label = 'Target' } of targets) {
            validateTarget(value, type, label);
            if (value === '') {
                resolved.push({ value, type });
                continue;
            }
            let parsed;
            let parts;
            try {
                parsed = type === 'msg' ? { key: value } : RED.util.parseContextStore(value);
                parts = RED.util.normalisePropertyExpression(
                    parsed.key,
                    type === 'msg' ? msg : undefined,
                );
                if (
                    parts.some(
                        (part) =>
                            !['string', 'number'].includes(typeof part) ||
                            ['__proto__', 'prototype', 'constructor'].includes(String(part)),
                    )
                ) {
                    throw new Error('Unsafe or unresolved property');
                }
                let property = value;
                if (
                    type === 'msg' &&
                    RED.util.normalisePropertyExpression(parsed.key).some(Array.isArray)
                ) {
                    // Freeze message-dependent indexes before either output can change their source.
                    const literals = parts.map((part) => {
                        if (typeof part === 'number' && Number.isSafeInteger(part) && part >= 0)
                            return String(part);
                        if (typeof part !== 'string' || !part)
                            throw new Error('Invalid property index');
                        const quote = part.includes('"') ? "'" : '"';
                        if (part.includes(quote)) throw new Error('Unrepresentable property index');
                        return quote + part + quote;
                    });
                    property =
                        literals[0] +
                        literals
                            .slice(1)
                            .map((part) => '[' + part + ']')
                            .join('');
                }
                resolved.push({ value: property, type });
            } catch {
                throw configurationError(`${label} is not a valid property path`);
            }
            const settings = RED.settings?.contextStorage;
            const names = Object.keys(settings || {}).filter(
                (name) => name !== '_' && name !== 'default',
            );
            const defaultStore =
                typeof settings?.default === 'string'
                    ? settings.default
                    : settings?.default
                      ? 'default'
                      : names[0] || 'memory';
            const store =
                !parsed.store ||
                parsed.store === 'default' ||
                parsed.store === '_' ||
                (RED.settings && !Object.hasOwn(settings || {}, parsed.store))
                    ? defaultStore
                    : parsed.store;
            active.push({ type, store, parts: parts.map(String), label });
        }
        for (let i = 0; i < active.length; i++) {
            for (let j = i + 1; j < active.length; j++) {
                const left = active[i];
                const right = active[j];
                if (left.type !== right.type || left.store !== right.store) continue;
                const length = Math.min(left.parts.length, right.parts.length);
                if (
                    left.parts.slice(0, length).every((part, index) => part === right.parts[index])
                ) {
                    throw configurationError(`${left.label} and ${right.label} must not overlap`);
                }
            }
        }
        return resolved;
    }

    // Node-RED throws when reading a nested property whose parent does not exist. In that
    // specific case there is nothing to merge. Never swallow a context-store or getter error.
    function missingParent(msg, property) {
        let parent = msg;
        const parts = RED.util.normalisePropertyExpression(property, msg);
        for (const key of parts.slice(0, -1)) {
            if (parent === undefined || parent === null) return true;
            const object = Object(parent);
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            if (!descriptor) return !(key in object);
            if (!('value' in descriptor)) return false;
            parent = descriptor.value;
        }
        return parent === undefined || parent === null;
    }

    async function writeTarget(node, property, type, msg, value, options = {}) {
        const { merge = false, isClosing = () => false } = options;
        validateTarget(property, type);
        if (property === '' || isClosing()) return false;
        if (merge) {
            let current;
            try {
                current = await node.getTypedProperty(property, type, msg);
            } catch (err) {
                if (isClosing()) return false;
                if (!(err instanceof TypeError && type === 'msg' && missingParent(msg, property))) {
                    throw err;
                }
            }
            if (isClosing()) return false;
            const existing =
                current &&
                typeof current === 'object' &&
                !Buffer.isBuffer(current) &&
                !Array.isArray(current)
                    ? current
                    : {};
            value = { ...existing, ...value };
        }
        // Keep encoded context-store selectors intact: Node-RED's context API resolves them.
        await node.setTypedProperty(property, type, msg, value);
        return !isClosing();
    }

    return { targetValue, validateTarget, validateDistinctTargets, writeTarget };
};

module.exports.TYPES = TYPES;
