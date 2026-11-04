'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Bind external boundaries lexically. No global fetch/require mutation and no fallback
// to real network when a mock is missing a route.
module.exports = function loadModule(
    filename,
    overrides = {},
    fetch = async () => {
        throw new Error('Unexpected network access in example test');
    },
) {
    const localRequire = createRequire(filename);
    const module = { exports: {} };
    vm.compileFunction(
        fs.readFileSync(filename, 'utf8'),
        ['exports', 'require', 'module', '__filename', '__dirname', 'fetch'],
        { filename },
    )(
        module.exports,
        (id) => (Object.hasOwn(overrides, id) ? overrides[id] : localRequire(id)),
        module,
        filename,
        path.dirname(filename),
        fetch,
    );
    return module.exports;
};
