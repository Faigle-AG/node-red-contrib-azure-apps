'use strict';

const { test } = require('./fixtures');
const { defineNodeSuite } = require('./node-suite');

// Register here so reports, UI navigation and file filters identify this node spec.
defineNodeSuite('azure-file-config', (title, run) => test(title, run), {
    referenceVariants: [
        {
            name: 'connection-string-hides-service-url',
            field: 'auth',
            values: { authType: 'connectionString' },
            hidden: ['#node-config-input-serviceUrl'],
        },
    ],
});
