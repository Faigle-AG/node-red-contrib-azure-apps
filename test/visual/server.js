'use strict';

// Editor-only server. Never point these tests at an existing Node-RED installation.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const RED = require('node-red');
const root = path.resolve(__dirname, '../..');
const pkg = require(path.join(root, 'package.json'));
const userDir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'node-red-visual-'));
// The parent may supply only its newly created, empty temporary directory.
// Reject existing data before creating links, initializing Node-RED or registering cleanup.
if (
    path.dirname(path.resolve(userDir)) !== path.resolve(os.tmpdir()) ||
    !path.basename(userDir).startsWith('node-red-visual-') ||
    !fs.lstatSync(userDir).isDirectory() ||
    fs.readdirSync(userDir).length !== 0
) {
    throw new Error('Visual server requires an empty node-red-visual-* temporary directory');
}
const modules = path.join(userDir, 'node_modules');
fs.mkdirSync(path.join(modules, '@faigle'), { recursive: true });
fs.symlinkSync(root, path.join(modules, pkg.name), 'junction');
fs.symlinkSync(
    path.dirname(require.resolve('@faigle/node-red-runtime-utils/package.json')),
    path.join(modules, '@faigle/node-red-runtime-utils'),
    'junction',
);

const folders = [
    { id: 'inbox', name: 'Inbox', path: 'Inbox' },
    { id: 'archive', name: 'Archive', path: 'Archive' },
    { id: 'visual-folder', name: 'Visual folder', path: 'Inbox / Visual folder' },
];
function json(res, status, value) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
}
const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    // The two editor refresh buttons never call Graph or depend on deployed credentials.
    if (req.method === 'GET' && /^\/email-(read|transfer)\/folders$/.test(pathname)) {
        return json(res, 200, folders);
    }
    if (
        !['GET', 'HEAD'].includes(req.method) &&
        !(req.method === 'POST' && pathname === '/settings/user')
    ) {
        return json(res, 403, { error: 'Visual test server: runtime mutations are disabled' });
    }
    RED.httpAdmin(req, res);
});
RED.init(server, {
    userDir,
    flowFile: 'visual-flows.json',
    credentialSecret: 'disposable-visual-test-key',
    safeMode: true,
    httpAdminRoot: '/',
    httpNodeRoot: false,
    telemetry: { enabled: false },
    editorTheme: { tours: false, projects: { enabled: false }, palette: { editable: false } },
    logging: { console: { level: 'warn', metrics: false, audit: false } },
});
let stopping = false;
async function stop() {
    if (stopping) return;
    stopping = true;
    try {
        await RED.stop();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    } finally {
        fs.rmSync(userDir, { recursive: true, force: true });
        process.exit(0);
    }
}
process.on('message', (message) => {
    if (message === 'stop') void stop();
});
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
process.on('disconnect', () => void stop());
server.listen(0, '127.0.0.1', async () => {
    try {
        await RED.start();
        process.send({ url: `http://127.0.0.1:${server.address().port}` });
    } catch (error) {
        console.error(error);
        await stop();
    }
});
