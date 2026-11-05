'use strict';

const assert = require('assert/strict');
const helper = require('node-red-node-test-helper');
const fileReadNode = require('../src/file-read.js');
const fileWriteNode = require('../src/file-write.js');
const fileTransferNode = require('../src/file-transfer.js');
const directoryActionNode = require('../src/directory-action.js');
const directoryTransferNode = require('../src/directory-transfer.js');
const { FakeShareServiceClient, fakeConfigNode } = require('./helpers/fake-share');
const {
    deferred,
    settle,
    holdCalls,
    holdFirst,
    observe,
    closeThen,
    closeAt,
    assertQuiet,
    countAborts,
} = require('./helpers/close');

helper.init(require.resolve('node-red'));

// The Azure Files storage nodes against the in-memory fake share. After close no new storage
// action starts, read-only steps stop at the next boundary and close aborts the read-only call in
// flight. A started action stops only between independent steps: once a file's data steps begin
// they run to the end. An action stopped after it changed storage fails with NODE_CLOSING, and a
// mutating call that fails after close reports its own error, as it may have changed storage.
// Close cancels no mutating call.
const NODES = {
    'azure-file-read': {
        module: fileReadNode,
        config: { source: 'in/report.txt', actionRead: true, target: 'file', targetType: 'msg' },
        last: 'downloadToBuffer',
        lastMutates: false,
        output: true,
    },
    'azure-file-write': {
        module: fileWriteNode,
        config: {
            action: 'write',
            target: 'in/new.txt',
            data: 'payload',
            dataType: 'msg',
            createDir: false,
        },
        last: 'uploadData',
        lastMutates: true,
    },
    'azure-file-transfer': {
        module: fileTransferNode,
        config: { action: 'delete', source: 'in/report.txt' },
        last: 'deleteIfExists',
        lastMutates: true,
    },
    'azure-directory-action': {
        module: directoryActionNode,
        config: { action: 'create', source: 'made', recursive: false, property: 'payload' },
        last: 'create',
        lastMutates: true,
        output: true,
    },
    'azure-directory-transfer': {
        module: directoryTransferNode,
        config: { action: 'move', source: 'in', destination: 'moved', recursive: false },
        last: 'rename',
        lastMutates: true,
    },
};

// An action that ended after close once it had changed storage: one error completion, which
// Node-RED reports once as the node's error, and no status or output.
function assertReported(seen, check) {
    assert.equal(seen.completions.length, 1);
    assert.ok(seen.completions[0] instanceof Error);
    check(seen.completions[0]);
    assert.deepEqual(seen.errors, [seen.completions[0]]);
    assert.equal(seen.sends, 0);
    assert.deepEqual(seen.statuses, []);
}

const EXPECT = {
    quiet: (seen) => assertQuiet(seen),
    // Stopped at a boundary after close.
    stopped: (seen) => assertReported(seen, (err) => assert.equal(err.code, 'NODE_CLOSING')),
    // Ended by a storage call that failed after close: that call's own error.
    failed: (seen) => assertReported(seen, (err) => assert.equal(err.message, 'storage failed')),
};

const WRITE = { target: 'out/new.txt', createDir: true };
const APPEND = { action: 'append', target: 'out/log.txt' };
const COPY_FILE = { action: 'copy', destination: 'in/copy.txt', createDir: false };
const DELETE_DIR = { action: 'delete', source: 'dir', recursive: true };
const COPY_DIR = { action: 'copy', destination: 'copied', recursive: true };
const log = (share) => share.addFile('out/log.txt', 'old');
const twoFiles = (share) => share.addFile('dir/a.txt', 'a').addFile('dir/b.txt', 'b');
const twoDirs = (share) => share.addDir('dir/s1').addDir('dir/s2');

// Close comes while the `gate` call ([method, path]) is held; the call is then released, fails
// (`fails`) or, with `atClose`, settles in the same tick as close; `failAbort` makes the first abort
// at close throw. `after` maps paths to what the share then holds: 'dir', null (nothing) or the
// file's content; `untried` lists methods and paths no call was made or attempted for; `check`
// adds assertions and `expect` names the outcome. `setup` prepares the share and `whileHeld`
// changes it while the call is held; `payload` is the input (default 'data').
const CASES = {
    'file-read read-only steps': [
        {
            title: 'a stat that settles at close downloads nothing',
            type: 'azure-file-read',
            config: { actionStat: true },
            gate: ['getProperties'],
            atClose: true,
            untried: ['downloadToBuffer'],
            expect: 'quiet',
        },
        {
            title: 'an existence check that settles at close reports nothing',
            type: 'azure-file-read',
            config: { actionRead: false, actionExists: true },
            gate: ['exists'],
            atClose: true,
            expect: 'quiet',
        },
    ],
    'started actions stop only between independent steps': [
        {
            title: 'an append stops before resizing; a directory that already existed is no change',
            setup: log,
            type: 'azure-file-write',
            config: { ...APPEND, createDir: true },
            payload: '+new',
            gate: ['getProperties'],
            after: { 'out/log.txt': 'old' },
            check: (share) =>
                assert.deepEqual(
                    share.mutations().map(({ method, path }) => ({ method, path })),
                    [{ method: 'createIfNotExists', path: 'out' }],
                ),
            expect: 'quiet',
        },
        {
            title: 'an append that has changed nothing stops quietly after its existence check',
            setup: log,
            type: 'azure-file-write',
            config: { ...APPEND, createDir: false },
            payload: '+new',
            gate: ['exists'],
            after: { 'out/log.txt': 'old' },
            untried: ['getProperties'],
            check: (share) => assert.deepEqual(share.mutations(), []),
            expect: 'quiet',
        },
        {
            title: 'a write stops after creating its directory, before uploading',
            type: 'azure-file-write',
            config: WRITE,
            gate: ['createIfNotExists', 'out'],
            after: { out: 'dir', 'out/new.txt': null },
            expect: 'stopped',
        },
        {
            title: 'a write stops between directory levels and writes no file',
            type: 'azure-file-write',
            config: { ...WRITE, target: 'out/a/new.txt' },
            gate: ['createIfNotExists', 'out'],
            after: { 'out/a': null, 'out/a/new.txt': null },
            expect: 'stopped',
        },
        {
            title: 'a copy stops before creating the destination and reports nothing',
            type: 'azure-file-transfer',
            config: COPY_FILE,
            gate: ['getProperties'],
            after: { 'in/copy.txt': null },
            expect: 'quiet',
        },
        {
            title: 'a move stops between directory levels and keeps the source',
            type: 'azure-file-transfer',
            config: { action: 'move', destination: 'moved/sub/report.txt' },
            gate: ['createIfNotExists', 'moved'],
            after: { 'in/report.txt': 'hello azure', 'moved/sub/report.txt': null },
            expect: 'stopped',
        },
        {
            title: 'a move stops after creating its directory, before renaming',
            type: 'azure-file-transfer',
            config: { action: 'move', destination: 'moved/report.txt' },
            gate: ['createIfNotExists', 'moved'],
            after: { 'in/report.txt': 'hello azure', 'moved/report.txt': null },
            expect: 'stopped',
        },
        {
            title: 'a move whose first directory level already existed has changed nothing and stops quietly',
            type: 'azure-file-transfer',
            config: { action: 'move', destination: 'in/sub/report.txt' },
            gate: ['createIfNotExists', 'in'],
            after: { 'in/report.txt': 'hello azure', 'in/sub': null },
            expect: 'quiet',
        },
        {
            title: 'a recursive create stops between directory levels',
            type: 'azure-directory-action',
            config: { source: 'a/b/c', recursive: true },
            gate: ['createIfNotExists', 'a'],
            after: { a: 'dir', 'a/b': null },
            expect: 'stopped',
        },
        {
            title: 'a recursive create that finishes at close completes quietly',
            type: 'azure-directory-action',
            config: { source: 'a/b', recursive: true },
            gate: ['createIfNotExists', 'a/b'],
            after: { 'a/b': 'dir' },
            expect: 'quiet',
        },
        {
            title: 'a recursive create whose levels so far already existed stops quietly',
            setup: (share) => share.addDir('a'),
            type: 'azure-directory-action',
            config: { source: 'a/b/c', recursive: true },
            gate: ['createIfNotExists', 'a'],
            after: { 'a/b': null },
            expect: 'quiet',
        },
        {
            title: 'a recursive delete whose subdirectory was already gone has changed nothing and stops quietly',
            setup: twoDirs,
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['deleteIfExists', 'dir/s1'],
            // Someone else removes the subdirectory while its delete is held.
            whileHeld: (share) => share.dirs.delete('dir/s1'),
            after: { 'dir/s2': 'dir' },
            expect: 'quiet',
        },
        {
            title: 'a recursive delete whose file was already gone has changed nothing and stops quietly',
            setup: twoFiles,
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['deleteIfExists', 'dir/a.txt'],
            whileHeld: (share) => share.files.delete('dir/a.txt'),
            after: { 'dir/b.txt': 'b' },
            expect: 'quiet',
        },
        {
            title: 'a recursive delete stops after removing a subdirectory, before the next item',
            setup: twoDirs,
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['deleteIfExists', 'dir/s1'],
            after: { 'dir/s1': null, 'dir/s2': 'dir' },
            expect: 'stopped',
        },
        {
            title: 'a recursive delete stops after the file being deleted, before the next page',
            setup: (share) => {
                twoFiles(share);
                share.pageSize = 1;
            },
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['deleteIfExists', 'dir/a.txt'],
            after: { 'dir/a.txt': null, 'dir/b.txt': 'b', dir: 'dir' },
            untried: ['listFilesAndDirectories:page'],
            expect: 'stopped',
        },
        {
            title: 'a recursive delete whose next page arrives at close deletes no further item',
            setup: (share) => {
                twoFiles(share);
                share.pageSize = 1;
            },
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['listFilesAndDirectories:page'],
            atClose: true,
            after: { 'dir/a.txt': null, 'dir/b.txt': 'b' },
            expect: 'stopped',
        },
        {
            title: 'a recursive delete stops before a subdirectory listed after its files',
            setup: (share) => share.addFile('dir/a.txt', 'a').addFile('dir/s/x.txt', 'x'),
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['deleteIfExists', 'dir/a.txt'],
            after: { 'dir/s/x.txt': 'x' },
            untried: ['dir/s'],
            expect: 'stopped',
        },
        {
            title: 'a recursive delete whose first page is empty stops before requesting the next',
            setup: (share) => {
                share.addFile('dir/a.txt', 'a');
                share.emptyFirstPage = true;
            },
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['listFilesAndDirectories', 'dir'],
            after: { 'dir/a.txt': 'a' },
            untried: ['listFilesAndDirectories:page'],
            expect: 'quiet',
        },
        {
            title: 'a recursive delete stops before deleting the directory itself once its items are gone',
            setup: (share) => share.addFile('dir/a.txt', 'a'),
            type: 'azure-directory-action',
            config: DELETE_DIR,
            gate: ['deleteIfExists', 'dir/a.txt'],
            after: { 'dir/a.txt': null, dir: 'dir' },
            expect: 'stopped',
        },
        {
            title: 'a recursive delete of an empty directory listed at close deletes nothing and reports nothing',
            setup: (share) => share.addDir('empty'),
            type: 'azure-directory-action',
            config: { ...DELETE_DIR, source: 'empty' },
            gate: ['listFilesAndDirectories', 'empty'],
            after: { empty: 'dir' },
            expect: 'quiet',
        },
        {
            title: 'a directory copy finishes the file it started, then copies no further file',
            setup: (share) => share.addFile('in/second.txt', 'second'),
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['create', 'copied/report.txt'],
            after: { 'copied/report.txt': 'hello azure', 'copied/second.txt': null },
            untried: ['in/second.txt'],
            expect: 'stopped',
        },
        {
            title: 'a directory copy whose last file finishes at close completes quietly',
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['create', 'copied/report.txt'],
            after: { 'copied/report.txt': 'hello azure' },
            expect: 'quiet',
        },
        {
            title: 'a directory copy stops before creating a file whose source is stat-ed at close',
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['getProperties', 'in/report.txt'],
            after: { copied: 'dir', 'copied/report.txt': null },
            expect: 'stopped',
        },
        {
            title: 'a directory copy whose listing arrives at close copies no file',
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['listFilesAndDirectories', 'in'],
            after: { copied: 'dir', 'copied/report.txt': null },
            expect: 'stopped',
        },
        {
            title: 'a directory copy stops before listing when close comes while the destination is created',
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['createIfNotExists', 'copied'],
            untried: ['listFilesAndDirectories'],
            expect: 'stopped',
        },
        {
            title: 'a directory copy into a destination that already existed has changed nothing and stops quietly',
            setup: (share) => share.addDir('copied'),
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['createIfNotExists', 'copied'],
            after: { 'copied/report.txt': null },
            expect: 'quiet',
        },
        {
            title: 'a directory copy stops before a subdirectory listed after its files',
            setup: (share) => share.addFile('in/sub/x.txt', 'x'),
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['create', 'copied/report.txt'],
            after: { 'copied/report.txt': 'hello azure', 'copied/sub': null },
            expect: 'stopped',
        },
        {
            title: 'a directory copy stops before requesting another page',
            setup: (share) => {
                share.addFile('in/second.txt', 'second');
                share.pageSize = 1;
            },
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['create', 'copied/report.txt'],
            untried: ['listFilesAndDirectories:page'],
            expect: 'stopped',
        },
        {
            title: 'a directory copy whose destination parent already existed has changed nothing and stops quietly',
            setup: (share) => share.addDir('p'),
            type: 'azure-directory-transfer',
            config: { ...COPY_DIR, destination: 'p/copied' },
            gate: ['createIfNotExists', 'p'],
            after: { 'p/copied': null },
            expect: 'quiet',
        },
        {
            title: 'a directory copy stops after creating the destination parent',
            type: 'azure-directory-transfer',
            config: { ...COPY_DIR, destination: 'p/copied' },
            gate: ['createIfNotExists', 'p'],
            after: { 'p/copied': null },
            expect: 'stopped',
        },
        {
            title: 'a directory move stops between directory levels and renames nothing',
            type: 'azure-directory-transfer',
            config: { action: 'move', destination: 'x/y/moved', recursive: true },
            gate: ['createIfNotExists', 'x'],
            after: { in: 'dir', 'x/y': null },
            expect: 'stopped',
        },
        {
            title: 'a directory move stops after creating the destination parent, before renaming',
            type: 'azure-directory-transfer',
            config: { action: 'move', destination: 'x/moved', recursive: true },
            gate: ['createIfNotExists', 'x'],
            after: { in: 'dir', 'x/moved': null },
            expect: 'stopped',
        },
    ],
    'a file whose data steps began finishes them': [
        {
            title: 'a copy that created its destination at close copies all its data, then reports nothing',
            type: 'azure-file-transfer',
            config: COPY_FILE,
            gate: ['create', 'in/copy.txt'],
            after: { 'in/copy.txt': 'hello azure' },
            expect: 'quiet',
        },
        {
            title: 'an append under way at close still writes all its data, then reports nothing',
            setup: log,
            type: 'azure-file-write',
            config: APPEND,
            payload: '+new',
            gate: ['resize'],
            after: { 'out/log.txt': 'old+new' },
            expect: 'quiet',
        },
    ],
    'a storage call that fails after close': [
        // A mutating call that fails may have changed storage, even as the action's first change,
        // so it reports its own error. [title, type, config, gate, setup]
        ...[
            [
                'reports its own error once the write created a directory',
                'azure-file-write',
                WRITE,
                ['uploadData'],
            ],
            [
                'reports its own error once the append resized the file',
                'azure-file-write',
                APPEND,
                ['uploadRange'],
                log,
            ],
            [
                'reports its own error once the copy created its destination',
                'azure-file-transfer',
                COPY_FILE,
                ['uploadRange', 'in/copy.txt'],
            ],
            [
                'reports its own error once the move created a directory',
                'azure-file-transfer',
                { action: 'move', destination: 'moved/report.txt' },
                ['rename'],
            ],
            [
                'reports its own error once the recursive create made a level',
                'azure-directory-action',
                { source: 'a/b', recursive: true },
                ['createIfNotExists', 'a/b'],
            ],
            [
                'reports its own error once the recursive delete removed a file',
                'azure-directory-action',
                DELETE_DIR,
                ['deleteIfExists', 'dir/b.txt'],
                twoFiles,
            ],
            [
                'reports its own error once the directory copy created its destination',
                'azure-directory-transfer',
                COPY_DIR,
                ['getProperties', 'in/report.txt'],
            ],
            [
                "reports its own error when an append's resize fails",
                'azure-file-write',
                APPEND,
                ['resize'],
                log,
            ],
            [
                "reports its own error when an append's upload of a new file fails",
                'azure-file-write',
                APPEND,
                ['uploadData'],
                (share) => share.addDir('out'),
            ],
            [
                "reports its own error when a write's first directory level fails",
                'azure-file-write',
                WRITE,
                ['createIfNotExists', 'out'],
            ],
            [
                "reports its own error when a copy's create fails",
                'azure-file-transfer',
                COPY_FILE,
                ['create', 'in/copy.txt'],
            ],
            [
                "reports its own error when a move's rename fails",
                'azure-file-transfer',
                { action: 'move', destination: 'in/moved.txt', createDir: false },
                ['rename'],
            ],
            [
                "reports its own error when a move's first directory level fails",
                'azure-file-transfer',
                { action: 'move', destination: 'moved/report.txt' },
                ['createIfNotExists', 'moved'],
            ],
            [
                'reports its own error when a non-recursive delete fails',
                'azure-directory-action',
                { action: 'delete', source: 'empty', recursive: false },
                ['deleteIfExists', 'empty'],
                (share) => share.addDir('empty'),
            ],
            [
                "reports its own error when a recursive create's first level fails",
                'azure-directory-action',
                { source: 'a/b', recursive: true },
                ['createIfNotExists', 'a'],
            ],
            [
                "reports its own error when a recursive delete's first file fails",
                'azure-directory-action',
                DELETE_DIR,
                ['deleteIfExists', 'dir/a.txt'],
                (share) => share.addFile('dir/a.txt', 'a'),
            ],
            [
                "reports its own error when a recursive delete's own directory fails",
                'azure-directory-action',
                { ...DELETE_DIR, source: 'empty' },
                ['deleteIfExists', 'empty'],
                (share) => share.addDir('empty'),
            ],
            [
                'reports its own error when the first create of a directory copy fails',
                'azure-directory-transfer',
                COPY_DIR,
                ['createIfNotExists', 'copied'],
            ],
            [
                "reports its own error when a directory copy's destination parent fails",
                'azure-directory-transfer',
                { ...COPY_DIR, destination: 'p/copied' },
                ['createIfNotExists', 'p'],
            ],
            [
                "reports its own error when a directory copy's file create fails",
                'azure-directory-transfer',
                COPY_DIR,
                ['create', 'copied/report.txt'],
                (share) => share.addDir('copied'),
            ],
            [
                'reports its own error when a range copy fails after the file was created',
                'azure-directory-transfer',
                COPY_DIR,
                ['uploadRange', 'copied/report.txt'],
                (share) => share.addDir('copied'),
            ],
        ].map(([title, type, config, gate, setup]) => ({
            title,
            setup,
            type,
            config,
            gate,
            fails: true,
            expect: 'failed',
        })),
        {
            title: 'stays quiet when a read fails before anything changed',
            setup: (share) => share.addDir('copied'),
            type: 'azure-directory-transfer',
            config: COPY_DIR,
            gate: ['getProperties', 'in/report.txt'],
            fails: true,
            expect: 'quiet',
        },
        {
            title: 'stays quiet when the existence check of an append fails',
            setup: log,
            type: 'azure-file-write',
            config: APPEND,
            payload: '+new',
            gate: ['exists'],
            fails: true,
            expect: 'quiet',
        },
    ],
    'azure-directory-action listing': [
        {
            title: 'an empty first page arriving at close requests no further page',
            setup: (share) => {
                share.addFile('dir/a.txt', 'a');
                share.emptyFirstPage = true;
            },
            type: 'azure-directory-action',
            config: { action: 'list', source: 'dir' },
            gate: ['listFilesAndDirectories', 'dir'],
            atClose: true,
            untried: ['listFilesAndDirectories:page'],
            expect: 'quiet',
        },
        {
            title: 'a page that arrives after a failed abort requests no further page',
            setup: (share) => {
                share.addFile('dir/a.txt', 'a');
                share.emptyFirstPage = true;
            },
            type: 'azure-directory-action',
            config: { action: 'list', source: 'dir' },
            gate: ['listFilesAndDirectories', 'dir'],
            failAbort: true,
            untried: ['listFilesAndDirectories:page'],
            expect: 'quiet',
        },
        {
            // One item per page: the first page, then page 2 (arriving at close), then page 3.
            title: 'a page that arrives at close fetches no further page',
            setup: (share) => {
                share.addFile('dir/a.txt', 'a').addFile('dir/b.txt', 'b').addFile('dir/c.txt', 'c');
                share.pageSize = 1;
            },
            type: 'azure-directory-action',
            config: { action: 'list', source: 'dir' },
            gate: ['listFilesAndDirectories:page'],
            atClose: true,
            check: (share) =>
                assert.equal(
                    share.attempts.filter((call) => call.method === 'listFilesAndDirectories:page')
                        .length,
                    1,
                ),
            expect: 'quiet',
        },
    ],
};

// file-read's download, stat and existence check, and directory-action's listing. The download
// is file-read's default action, whose control is the per-type one.
const READS = [
    { type: 'azure-file-read', method: 'downloadToBuffer' },
    {
        type: 'azure-file-read',
        method: 'getProperties',
        config: { actionRead: false, actionStat: true },
    },
    {
        type: 'azure-file-read',
        method: 'exists',
        config: { actionRead: false, actionExists: true },
    },
    {
        type: 'azure-directory-action',
        method: 'listFilesAndDirectories',
        config: { action: 'list', source: 'in' },
    },
];

describe('Azure Files storage nodes: close during in-flight work', function () {
    this.timeout(10000);
    let service;
    let share;

    beforeEach(function (done) {
        service = new FakeShareServiceClient();
        share = service.share('share');
        share.addFile('in/report.txt', 'hello azure');
        helper.startServer(done);
    });

    afterEach(function (done) {
        helper.unload().then(() => helper.stopServer(done));
    });

    async function load(type, nodeConfig = {}) {
        await helper.load(
            [fakeConfigNode(service), NODES[type].module],
            [
                { id: 'cfg', type: 'azure-file-config' },
                {
                    id: 'n1',
                    type,
                    config: 'cfg',
                    shareName: 'share',
                    shareNameType: 'str',
                    ...NODES[type].config,
                    ...nodeConfig,
                    wires: [['out']],
                },
                { id: 'out', type: 'helper' },
            ],
        );
        return helper.getNode('n1');
    }

    // Starts the action and returns once the gated call is held.
    async function startHeld(type, config, gateArgs, payload = 'data') {
        const n1 = await load(type, config);
        const gate = share.gateOnce(...gateArgs);
        n1.receive({ payload });
        await gate.reached;
        return { n1, gate };
    }

    const tried = (name) =>
        [...share.calls, ...share.attempts].some(
            (call) => call.method === name || call.path === name,
        );

    for (const type of Object.keys(NODES)) {
        const spec = NODES[type];

        describe(type, function () {
            it('closing while its values are read starts no storage call and completes quietly', async function () {
                const n1 = await load(type);
                const reads = holdFirst(n1, 'getValidatedProperty');
                n1.receive({ payload: 'data' });
                await settle();
                assert.equal(reads.length, 1);
                const seen = await closeThen(n1, () => reads[0].release());
                assert.deepEqual(share.calls, []);
                assert.deepEqual(service.requestedShares, []);
                assertQuiet(seen);
            });

            it('concurrent inputs held at their first read all complete quietly after close', async function () {
                const n1 = await load(type);
                const reads = holdCalls(n1, 'getValidatedProperty');
                n1.receive({ payload: 'a' });
                n1.receive({ payload: 'b' });
                await settle();
                assert.equal(reads.length, 2);
                const seen = await closeThen(n1, () =>
                    reads.forEach((read) => read.reject(new Error('context store failed'))),
                );
                assert.deepEqual(share.calls, []);
                assertQuiet(seen, 2);
            });

            it('a final storage call that succeeds after close writes no output and is not reported', async function () {
                const { n1, gate } = await startHeld(type, {}, [spec.last]);
                const writes = holdCalls(n1, 'setTypedProperty');
                await settle();
                const seen = await closeThen(n1, () => gate.release());
                assert.equal(writes.length, 0);
                assertQuiet(seen);
            });

            it(`a final storage call that fails after close ${spec.lastMutates ? 'reports its own error' : 'is not reported'}`, async function () {
                const { n1, gate } = await startHeld(type, {}, [spec.last]);
                await settle();
                const seen = await closeThen(n1, () => gate.release(new Error('storage failed')));
                EXPECT[spec.lastMutates ? 'failed' : 'quiet'](seen);
            });

            for (const outcome of spec.output ? ['resolves', 'rejects'] : []) {
                it(`an output write that ${outcome} after close reports nothing`, async function () {
                    const n1 = await load(type);
                    const writes = holdCalls(n1, 'setTypedProperty');
                    n1.receive({ payload: 'data' });
                    await settle();
                    assert.equal(writes.length, 1);
                    const seen = await closeThen(n1, () =>
                        outcome === 'resolves'
                            ? writes[0].resolve()
                            : writes[0].reject(new Error('context store failed')),
                    );
                    assertQuiet(seen);
                });
            }

            // Control: passes before and after close handling was added.
            it('an action that completes before close is sent and not aborted at close', async function () {
                const n1 = await load(type);
                const seen = observe(n1);
                n1.receive({ payload: 'data' });
                await settle();
                assert.equal(seen.sends, 1);
                assert.deepEqual(seen.completions, [undefined]);
                assert.equal(await countAborts(() => n1.close()), 0);
            });
        });
    }

    for (const [section, cases] of Object.entries(CASES)) {
        describe(section, function () {
            for (const c of cases) {
                it(c.title, async function () {
                    if (c.setup) c.setup(share);
                    const { n1, gate } = await startHeld(c.type, c.config, c.gate, c.payload);
                    if (c.whileHeld) c.whileHeld(share);
                    await settle();
                    const outcome = c.fails ? new Error('storage failed') : undefined;
                    const seen = c.atClose
                        ? await closeAt(n1, () => gate.release())
                        : await closeThen(
                              n1,
                              () => gate.release(outcome),
                              c.failAbort &&
                                  (() => countAborts(() => n1.close(), { failFirst: true })),
                          );
                    for (const [path, want] of Object.entries(c.after || {})) {
                        if (want === 'dir') assert.ok(share.dirs.has(path), path);
                        else if (want === null)
                            assert.ok(!share.dirs.has(path) && !share.files.has(path), path);
                        else assert.equal(share.readFile(path), want, path);
                    }
                    for (const name of c.untried || []) assert.equal(tried(name), false, name);
                    if (c.check) c.check(share);
                    EXPECT[c.expect](seen);
                });
            }
        });
    }

    describe('output after close', function () {
        it('closing while file-read reads its target starts no target write', async function () {
            const n1 = await load('azure-file-read');
            // Hold only the read of the output target (msg.file); other reads go through.
            const targetReads = [];
            const read = n1.getTypedProperty.bind(n1);
            n1.getTypedProperty = (value, type, msg) => {
                if (value !== 'file' || type !== 'msg') return read(value, type, msg);
                const call = deferred();
                targetReads.push(call);
                return call.promise;
            };
            const writes = holdCalls(n1, 'setTypedProperty');
            n1.receive({});
            await settle();
            assert.equal(targetReads.length, 1);
            const seen = await closeThen(n1, () => targetReads[0].resolve({}));
            assert.equal(writes.length, 0);
            assertQuiet(seen);
        });

        it('an output write that fails after a finished recursive create stays quiet', async function () {
            const n1 = await load('azure-directory-action', { source: 'a/b', recursive: true });
            const writes = holdCalls(n1, 'setTypedProperty');
            n1.receive({});
            await settle();
            assert.equal(writes.length, 1);
            const seen = await closeThen(n1, () =>
                writes[0].reject(new Error('context store failed')),
            );
            assertQuiet(seen);
        });
    });

    describe('read-only calls are aborted at close', function () {
        for (const read of READS) {
            describe(`${read.type} ${read.method}`, function () {
                // Whether the abortSignal of each call was aborted, in call order.
                const aborted = () =>
                    share.signals
                        .filter((entry) => entry.method === read.method)
                        .map((entry) => entry.signal?.aborted);

                it('close aborts the call in flight and completes quietly', async function () {
                    // The gate is never released: only the abort can end the call.
                    const { n1 } = await startHeld(read.type, read.config, [read.method]);
                    await settle();
                    const seen = observe(n1);
                    await n1.close();
                    await settle();
                    assert.deepEqual(aborted(), [true]);
                    assertQuiet(seen);
                });

                it('two calls in flight are both aborted at close, even if one abort throws', async function () {
                    const n1 = await load(read.type, read.config);
                    const warnings = [];
                    n1.on('call:warn', (call) => warnings.push(call.args[0]));
                    const gates = [share.gateOnce(read.method), share.gateOnce(read.method)];
                    n1.receive({});
                    n1.receive({});
                    await Promise.all(gates.map((gate) => gate.reached));
                    await settle();
                    const seen = observe(n1);
                    await countAborts(() => n1.close(), { failFirst: true });
                    // The first abort threw, so one call is still open; let it finish after close.
                    gates.forEach((gate) => gate.release());
                    await settle();
                    assert.deepEqual(aborted().sort(), [false, true]);
                    assert.equal(warnings.length, 1);
                    assertQuiet(seen, 2);
                });

                if (read.config) {
                    it('a call that finished before close is sent and not aborted at close', async function () {
                        const n1 = await load(read.type, read.config);
                        const seen = observe(n1);
                        n1.receive({});
                        await settle();
                        assert.equal(seen.sends, 1);
                        assert.deepEqual(seen.completions, [undefined]);
                        assert.equal(await countAborts(() => n1.close()), 0);
                    });
                }
            });
        }
    });

    describe('fake share', function () {
        const report = () =>
            share.rootDirectoryClient.getDirectoryClient('in').getFileClient('report.txt');

        it('a read with an aborted signal fails with an AbortError at once and sends nothing', async function () {
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(report().exists({ abortSignal: controller.signal }), {
                name: 'AbortError',
            });
            assert.deepEqual(share.calls, []);
        });

        it('a held read fails with an AbortError when its signal aborts', async function () {
            const controller = new AbortController();
            const gate = share.gateOnce('downloadToBuffer');
            const download = report().downloadToBuffer(0, undefined, {
                abortSignal: controller.signal,
            });
            await gate.reached;
            controller.abort();
            await assert.rejects(download, { name: 'AbortError' });
        });
    });
});
