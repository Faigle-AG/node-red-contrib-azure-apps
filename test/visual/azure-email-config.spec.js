'use strict';

const { test } = require('./fixtures');
const { defineNodeSuite } = require('./node-suite');

// Register here so reports, UI navigation and file filters identify this node spec.
defineNodeSuite('azure-email-config', (title, run) => test(title, run));
