const assert = require('assert/strict');
const helper = require('node-red-node-test-helper');
const directoryWatchNode = require('../src/directory-watch.js');
const { FakeShareServiceClient, fakeConfigNode, restError } = require('./helpers/fake-share');
const { collect, delay } = require('./helpers/harness');

helper.init(require.resolve('node-red'));

const POLL_MS = 250;
const AWAIT = { awaitWriteFinish: true };

describe('azure-directory-watch node', function () {
    this.timeout(5000);

    let service;
    let share;
    let restoreTimers = null;

    function load(nodeConfig) {
        const flow = [
            { id: 'f1', type: 'tab' },
            { id: 'cfg', type: 'azure-file-config' },
            {
                id: 'n1',
                z: 'f1',
                type: 'azure-directory-watch',
                config: 'cfg',
                shareName: 'share',
                shareNameType: 'str',
                source: 'watch',
                target: 'file',
                targetType: 'msg',
                pollInterval: POLL_MS,
                awaitWriteFinish: false,
                wires: [['out']],
                ...nodeConfig,
            },
            { id: 'out', z: 'f1', type: 'helper' },
        ];
        return helper.load([fakeConfigNode(service), directoryWatchNode], flow);
    }

    // A watcher that waits for stable files and skips the initial content; its first scan is done.
    async function loadAwaitNew(nodeConfig) {
        await load({
            ...AWAIT,
            ignoreInitial: true,
            pollInterval: '1000',
            stabilityThreshold: '200',
            ...nodeConfig,
        });
        await delay(100);
    }

    function errorLogs() {
        return helper
            .log()
            .args.map((args) => args[0])
            .filter((entry) => entry.id === 'n1' && entry.level === helper.log().ERROR);
    }

    // Counts sends, statuses and errors a node reports from now on.
    function track(node) {
        const counts = { sends: 0, statuses: 0, errors: 0 };
        node.on('call:send', () => (counts.sends += 1));
        node.on('call:status', () => (counts.statuses += 1));
        node.on('call:error', () => (counts.errors += 1));
        return counts;
    }

    // Lets already-scheduled spy notifications (process.nextTick) arrive.
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const waitUntil = (time) => delay(Math.max(0, time - Date.now()));
    const actions = (events) => events.map((msg) => msg.file.action);
    const listCalls = () =>
        share.calls.filter((call) => call.method === 'listFilesAndDirectories').length;
    const propertyCalls = (filePath) =>
        share.calls.filter((call) => call.method === 'getProperties' && call.path === filePath);

    function failPolls(count) {
        for (let i = 0; i < count; i++) {
            share.failOnce('listFilesAndDirectories', 'watch', restError(503, 'ServerBusy'));
        }
    }

    // Resolves with the first event for `filePath` and the time it arrived.
    function nextEvent(filePath) {
        const out = helper.getNode('out');
        return new Promise((resolve) => {
            out.on('input', function onInput(msg) {
                if (msg.file.path !== filePath) return;
                out.removeListener('input', onInput);
                resolve({ at: Date.now(), msg });
            });
        });
    }

    function eventsFor(filePath) {
        const events = [];
        helper.getNode('out').on('input', (msg) => {
            if (msg.file.path === filePath) events.push(msg);
        });
        return events;
    }

    // Resolves with the time of the first properties request for `filePath`.
    async function firstObservation(filePath) {
        for (let i = 0; i < 300 && propertyCalls(filePath).length === 0; i++) await delay(5);
        assert.ok(propertyCalls(filePath).length > 0, `${filePath} was never observed`);
        return propertyCalls(filePath)[0].at;
    }

    // Wraps the watcher's output write; `wrap(write, file)` decides when and whether it runs.
    function interceptOutput(wrap) {
        const node = helper.getNode('n1');
        const write = node.setTypedProperty;
        node.setTypedProperty = (...args) => wrap(() => write.apply(node, args), args[3]);
        return node;
    }

    // Routes this module's own setTimeout calls through `handle`; afterEach restores. Test-only.
    function patchWatchTimers(handle) {
        const original = global.setTimeout;
        global.setTimeout = function (callback, ms, ...args) {
            const caller = new Error().stack.split('\n')[2] || '';
            if (!caller.includes('directory-watch.js')) return original(callback, ms, ...args);
            return handle(original, callback, ms, ...args);
        };
        restoreTimers = () => (global.setTimeout = original);
    }

    // Runs this module's timers after 1 ms and returns the delays it asked for, so long backoff
    // sequences can be checked without waiting for them.
    function compressWatchTimers() {
        const requested = [];
        patchWatchTimers((setTimer, callback, ms, ...args) => {
            requested.push(ms);
            return setTimer(callback, 1, ...args);
        });
        return requested;
    }

    // Records the timers this module asks for, without changing them.
    function recordWatchTimers() {
        const requested = [];
        patchWatchTimers((setTimer, callback, ms, ...args) => {
            requested.push({ ms, at: Date.now() });
            return setTimer(callback, ms, ...args);
        });
        return requested;
    }

    beforeEach(function (done) {
        service = new FakeShareServiceClient();
        share = service.share('share');
        share.addFile('watch/a.txt', 'a');
        share.addDir('watch/dir');
        share.addFile('watch/dir/nested.txt', 'n');
        helper.startServer(done);
    });

    afterEach(function (done) {
        if (restoreTimers) restoreTimers();
        restoreTimers = null;
        helper.unload();
        helper.stopServer(done);
    });

    it('emits add for existing files on the initial scan, skipping directories and ignored names', async function () {
        share.addFile('watch/skip.tmp', 't');
        await load({ ignoredFiles: '\\.tmp$' });

        const messages = await collect(helper, 'out', 150);

        assert.equal(messages.length, 1);
        const file = messages[0].file;
        assert.equal(file.action, 'add');
        assert.equal(file.filetype, 'file');
        assert.equal(file.source, 'watch');
        assert.equal(file.path, 'watch/a.txt');
        assert.equal(file.base, 'a.txt');
        assert.equal(file.stats.contentLength, 1);
    });

    it('emits directories and nested files when enabled by filterDirs and depth', async function () {
        await load({ filterDirs: true, depth: 1 });

        const messages = await collect(helper, 'out', 150);

        assert.deepEqual(messages.map((msg) => [msg.file.filetype, msg.file.path]).sort(), [
            ['directory', 'watch/dir'],
            ['file', 'watch/a.txt'],
            ['file', 'watch/dir/nested.txt'],
        ]);
    });

    it('emits add, change and delete between polls after ignoreInitial', async function () {
        await load({ ignoreInitial: true, watchChange: true, watchDelete: true });
        assert.deepEqual(await collect(helper, 'out', 150), []);

        share.addFile('watch/b.txt', 'b');
        const added = await collect(helper, 'out', POLL_MS + 150);
        assert.deepEqual(
            added.map((msg) => [msg.file.action, msg.file.path]),
            [['add', 'watch/b.txt']],
        );

        share.addFile('watch/b.txt', 'bb');
        const changed = await collect(helper, 'out', POLL_MS + 150);
        assert.deepEqual(
            changed.map((msg) => [msg.file.action, msg.file.path]),
            [['change', 'watch/b.txt']],
        );

        share.files.delete('watch/b.txt');
        const deleted = await collect(helper, 'out', POLL_MS + 150);
        assert.equal(deleted.length, 1);
        assert.equal(deleted[0].file.action, 'delete');
        assert.equal(deleted[0].file.stats, null);
    });

    for (const [title, nodeConfig, check] of [
        [
            'a missing share name with its code',
            { shareName: '' },
            (err) => assert.equal(err.code, 'SHARE_NAME_MISSING'),
        ],
        [
            'an invalid ignoredFiles regex',
            { ignoredFiles: '(' },
            (err) => assert.ok(err instanceof SyntaxError),
        ],
    ]) {
        it(`reports ${title} once at startup and does not poll`, async function () {
            await load(nodeConfig);
            await delay(POLL_MS * 2);

            assert.ok(helper.getNode('n1'));
            const errors = errorLogs();
            assert.equal(errors.length, 1);
            check(errors[0].msg);
            assert.deepEqual(share.calls, []);
        });
    }

    it('stops polling after close', async function () {
        await load({});
        await delay(100);
        helper.unload();
        const callsAtClose = share.calls.length;

        await delay(POLL_MS * 2);

        assert.equal(share.calls.length, callsAtClose);
    });

    const holdInitialScan = async () => {
        const gate = share.gateOnce('listFilesAndDirectories', 'watch');
        await load({});
        return gate;
    };
    // Each case holds one request, closes the watcher, then lets the request finish.
    for (const [title, hold, outcome] of [
        ['the initial scan is held', holdInitialScan],
        [
            'the initial scan is held and then fails',
            holdInitialScan,
            restError(500, 'InternalError'),
        ],
        [
            'a later scan of new files is held',
            async () => {
                await load({});
                await delay(100);
                const gate = share.gateOnce('listFilesAndDirectories', 'watch');
                share.addFile('watch/n1.txt', '1');
                share.addFile('watch/n2.txt', '2');
                share.addFile('watch/n3.txt', '3');
                return gate;
            },
        ],
        [
            'an item lookup of a paged listing is held and then fails with 404',
            async () => {
                share.pageSize = 1;
                const gate = share.gateOnce('getProperties', 'watch/a.txt');
                await load({});
                return gate;
            },
            restError(404, 'ResourceNotFound'),
        ],
        [
            'a sub-directory listing of a paged recursive scan is held',
            async () => {
                share.pageSize = 1;
                share.addFile('watch/z.txt', 'z');
                const gate = share.gateOnce('listFilesAndDirectories', 'watch/dir');
                await load({ depth: 1 });
                return gate;
            },
        ],
    ]) {
        it(`stays silent and requests nothing after close while ${title}`, async function () {
            const gate = await hold();
            await gate.reached;
            const counts = track(helper.getNode('n1'));

            await helper.unload();
            await settle();
            const atClose = { ...counts };
            const callsAtClose = share.calls.length;
            gate.release(outcome);
            await delay(POLL_MS * 2);

            assert.deepEqual(counts, atClose);
            assert.deepEqual(share.calls.slice(callsAtClose), []);
        });
    }

    it('sends nothing and starts no new output writes after close when one write was in flight', async function () {
        await load({ ignoreInitial: true });
        let release;
        let writes = 0;
        const gate = new Promise((resolve) => (release = resolve));
        const node = interceptOutput(async (write) => {
            writes += 1;
            if (writes === 1) await gate;
            return write();
        });
        share.addFile('watch/n1.txt', '1');
        share.addFile('watch/n2.txt', '2');
        share.addFile('watch/n3.txt', '3');
        for (let i = 0; i < 100 && writes === 0; i++) await delay(10);
        const counts = track(node);

        await helper.unload();
        await settle();
        const atClose = { ...counts };
        release();
        await delay(100);

        assert.equal(writes, 1, 'only the write already in flight at close');
        assert.deepEqual(counts, atClose);
    });

    it('creates no stability timers after close when a directory send resumes', async function () {
        share.addFile('watch/z2.txt', 'z');
        await load({ ...AWAIT, filterDirs: true });
        let release;
        let gated = false;
        const gate = new Promise((resolve) => (release = resolve));
        interceptOutput(async (write, file) => {
            if (!gated && file && file.filetype === 'directory') {
                gated = true;
                await gate;
            }
            return write();
        });
        for (let i = 0; i < 200 && !gated; i++) await delay(5);
        assert.equal(gated, true);
        const timers = recordWatchTimers();

        await helper.unload();
        await settle();
        const closedAt = Date.now();
        release();
        await delay(100);

        assert.deepEqual(
            timers.filter((t) => t.at >= closedAt),
            [],
        );
    });

    describe('stability re-check (awaitWriteFinish)', function () {
        it('releases a stable file about one threshold after it was seen, before the next poll', async function () {
            const t0 = Date.now();
            await load({ ...AWAIT, pollInterval: '1000', stabilityThreshold: '300' });
            const { at } = await nextEvent('watch/a.txt');

            assert.ok(at - t0 >= 300 && at - t0 < 900, `released ${at - t0} ms after start`);
        });

        it("counts the threshold from the file's own observation even when the scan is slow", async function () {
            share.addFile('watch/z.txt', 'z');
            const gate = share.gateOnce('getProperties', 'watch/z.txt');
            const t0 = Date.now();
            await load({ ...AWAIT, pollInterval: '2000', stabilityThreshold: '600' });
            const added = nextEvent('watch/a.txt');
            await gate.reached;
            await delay(1200);
            gate.release();
            const { at } = await added;

            assert.ok(at - t0 >= 600 && at - t0 < 2200, `released ${at - t0} ms after start`);
        });

        it('waits at least the threshold when it is about twice the poll interval', async function () {
            await loadAwaitNew({ pollInterval: POLL_MS, stabilityThreshold: '500' });
            const added = nextEvent('watch/new.txt');
            const t0 = Date.now();
            share.addFile('watch/new.txt', 'n');
            const { at } = await added;

            assert.ok(at - t0 >= 500 && at - t0 < 1150, `released ${at - t0} ms after creation`);
        });

        it('treats an advancing SMB last-write time (fileLastWriteOn) as an unfinished write', async function () {
            await loadAwaitNew({ pollInterval: POLL_MS, stabilityThreshold: '600' });
            const fixed = { etag: 'fixed', lastModified: new Date(0), contentLength: 10 };
            share.addFile('watch/upload.bin', '0123456789');
            share.setFileProperties('watch/upload.bin', { ...fixed, fileLastWriteOn: new Date() });

            const events = [];
            helper.getNode('out').on('input', (msg) => events.push(msg.file.path));
            for (let i = 0; i < 6; i++) {
                await delay(200);
                share.setFileProperties('watch/upload.bin', { fileLastWriteOn: new Date() });
            }
            assert.deepEqual(events, [], 'no add while the last-write time keeps moving');

            await delay(600 + POLL_MS * 3);
            assert.deepEqual(events, ['watch/upload.bin']);
        });

        it('defers a due re-check while polls are failing, and reports the outage once', async function () {
            await loadAwaitNew({ pollInterval: POLL_MS, stabilityThreshold: '300' });
            const events = eventsFor('watch/new.txt');
            share.addFile('watch/new.txt', 'n');
            await firstObservation('watch/new.txt');
            failPolls(2);
            await delay(2000);

            const windows = share.faultHits.map((hit, index) => ({
                from: hit.at,
                to: hit.at + POLL_MS * 2 ** index,
            }));
            assert.equal(windows.length, 2);
            const recheckDuringBackoff = propertyCalls('watch/new.txt').filter((call) =>
                windows.some((w) => call.at > w.from && call.at < w.to - 20),
            );
            assert.deepEqual(recheckDuringBackoff, []);
            assert.equal(events.length, 1);
            assert.equal(errorLogs().length, 1);
        });

        it('ignores a stale in-flight re-check after the file was deleted and re-created', async function () {
            this.timeout(8000);
            const same = { etag: 'same', lastModified: new Date(0) };
            await loadAwaitNew();
            const events = eventsFor('watch/x.txt');
            share.addFile('watch/x.txt', 'x');
            share.setFileProperties('watch/x.txt', same);
            await firstObservation('watch/x.txt');
            const gate = share.gateOnce('getProperties', 'watch/x.txt');
            await gate.reached;

            share.files.delete('watch/x.txt');
            const scansBefore = listCalls();
            for (let i = 0; i < 400 && listCalls() === scansBefore; i++) await delay(5);
            await delay(100);
            share.addFile('watch/x.txt', 'x');
            share.setFileProperties('watch/x.txt', same);
            const seenBefore = propertyCalls('watch/x.txt').length;
            for (let i = 0; i < 400 && propertyCalls('watch/x.txt').length === seenBefore; i++) {
                await delay(5);
            }
            const recreatedSeenAt = propertyCalls('watch/x.txt')[seenBefore].at;
            const added = nextEvent('watch/x.txt');
            gate.release();
            const { at } = await added;
            await delay(400);

            assert.equal(events.length, 1);
            assert.ok(
                at - recreatedSeenAt >= 190,
                `the stale result released the new file early (${at - recreatedSeenAt} ms)`,
            );
        });

        it('keeps a pending add when a re-check briefly finds the file missing', async function () {
            this.timeout(6000);
            await loadAwaitNew();
            const events = eventsFor('watch/y.txt');
            share.addFile('watch/y.txt', 'first');
            await firstObservation('watch/y.txt');
            share.files.delete('watch/y.txt');
            await delay(400);
            share.addFile('watch/y.txt', 'second!');
            await delay(1600);

            assert.equal(events.length, 1);
            assert.equal(events[0].file.action, 'add');
            assert.equal(events[0].file.stats.contentLength, 7);
        });

        it('does not roll a pending file back to an older scan result that completes later', async function () {
            this.timeout(6000);
            await loadAwaitNew({ pollInterval: '500', stabilityThreshold: '600' });
            const events = eventsFor('watch/p.txt');
            share.addFile('watch/p.txt', 'one');
            share.addFile('watch/q.txt', 'q');
            const t1 = await firstObservation('watch/p.txt');
            const gate = share.gateOnce('getProperties', 'watch/q.txt');
            await gate.reached;
            await waitUntil(t1 + 550);
            share.addFile('watch/p.txt', 'three');
            await waitUntil(t1 + 900);
            gate.release();
            await waitUntil(t1 + 1550);

            assert.equal(events.length, 1, 'released once, without a rollback delay');
            assert.equal(events[0].file.stats.contentLength, 5);
        });

        // The re-check of generation 'one' is held while a poll sees 'three', then completes.
        for (const [title, outcome, until, errors] of [
            ['succeeds', undefined, 2100, 0],
            ['fails with 404', restError(404, 'ResourceNotFound'), 1700, 0],
            ['fails with a server error', restError(500, 'InternalError'), 2900, 1],
        ]) {
            it(`runs one re-check per file at a time and releases the newer generation when the older re-check ${title}`, async function () {
                this.timeout(6000);
                await loadAwaitNew();
                const events = eventsFor('watch/r.txt');
                share.addFile('watch/r.txt', 'one');
                const t1 = await firstObservation('watch/r.txt');
                const gate = share.gateOnce('getProperties', 'watch/r.txt');
                await gate.reached;
                const issuedAt = Date.now();
                share.addFile('watch/r.txt', 'three');
                await waitUntil(t1 + 1300);
                const whileInFlight = propertyCalls('watch/r.txt').filter(
                    (call) => call.at > issuedAt,
                );
                gate.release(outcome);
                await waitUntil(t1 + until);

                assert.equal(whileInFlight.length, 1, 'only the poll scan, no second re-check');
                assert.equal(events.length, 1, 'the newer generation is released once');
                assert.equal(events[0].file.stats.contentLength, 5);
                assert.equal(errorLogs().length, errors);
            });
        }

        // A re-check is held across a poll that sees the same version with new metadata (not part
        // of the signature), then completes.
        for (const [title, outcome, until, errors] of [
            ['with the properties it was issued for', 'as-issued', 1600, 0],
            ['with the current properties', undefined, 1600, 0],
            ['with 404', restError(404, 'ResourceNotFound'), 1600, 0],
            ['with a server error', restError(500, 'InternalError'), 3200, 1],
        ]) {
            it(`releases once with the newest metadata when an older re-check completes ${title} after an unchanged poll`, async function () {
                this.timeout(8000);
                await loadAwaitNew();
                const events = eventsFor('watch/s.txt');
                share.addFile('watch/s.txt', 'same', { contentType: 'text/old' });
                const t1 = await firstObservation('watch/s.txt');
                const gate = share.gateOnce('getProperties', 'watch/s.txt');
                await gate.reached;
                share.setFileProperties('watch/s.txt', { contentType: 'text/new' });
                const scans = listCalls();
                for (let i = 0; i < 400 && listCalls() === scans; i++) await delay(5);
                await waitUntil(t1 + 1100);
                gate.release(outcome);
                await waitUntil(t1 + until);

                assert.equal(events.length, 1);
                assert.equal(events[0].file.stats.contentType, 'text/new');
                assert.equal(errorLogs().length, errors);
            });
        }

        it('reports an output failure when a re-checked file is released', async function () {
            this.timeout(6000);
            const unhandled = [];
            const onUnhandled = (reason) => unhandled.push(reason);
            process.on('unhandledRejection', onUnhandled);
            try {
                await loadAwaitNew();
                interceptOutput(async () => {
                    throw new Error('context store unavailable');
                });
                share.addFile('watch/o.txt', 'o');
                await delay(1600);

                assert.deepEqual(unhandled, []);
                assert.ok(
                    errorLogs().some(
                        (entry) => entry.msg && entry.msg.message === 'context store unavailable',
                    ),
                );
            } finally {
                process.removeListener('unhandledRejection', onUnhandled);
            }
        });

        it('defers other due re-checks and the next poll after a re-check fails', async function () {
            this.timeout(6000);
            await loadAwaitNew({ stabilityThreshold: '300' });
            share.addFile('watch/a2.txt', 'a');
            share.addFile('watch/b2.txt', 'b');
            const gate = share.gateOnce('getProperties', 'watch/b2.txt');
            await gate.reached;
            share.failOnce('getProperties', 'watch/a2.txt', restError(500, 'InternalError'));
            await delay(100);
            gate.release();
            await delay(1600);

            assert.equal(share.faultHits.length, 1);
            const failedAt = share.faultHits[0].at;
            const early = share.calls.filter(
                (call) =>
                    call.at > failedAt &&
                    call.at < failedAt + 1000 - 30 &&
                    (call.method === 'listFilesAndDirectories' ||
                        (call.method === 'getProperties' && call.path === 'watch/b2.txt')),
            );
            assert.deepEqual(early, [], 'nothing issued before the shared not-before time');
            assert.equal(errorLogs().length, 1);
        });

        it('does not report a Change for the state an Add was just released with', async function () {
            this.timeout(6000);
            await loadAwaitNew({ watchChange: true });
            const events = eventsFor('watch/f.txt');
            share.addFile('watch/f.txt', 'one');
            const t1 = await firstObservation('watch/f.txt');
            await waitUntil(t1 + 100);
            share.addFile('watch/f.txt', 'three');
            await waitUntil(t1 + 1700);

            assert.deepEqual(actions(events), ['add']);
        });
    });

    describe('stability re-check, old snapshots', function () {
        it('does not turn an old scan that completes after a release into a Change', async function () {
            this.timeout(8000);
            share.addFile('watch/zz.txt', 'z');
            await load({ ...AWAIT, watchChange: true, stabilityThreshold: '600' });
            const events = eventsFor('watch/a.txt');
            await firstObservation('watch/zz.txt');
            const gate = share.gateOnce('getProperties', 'watch/zz.txt');
            await gate.reached;
            share.addFile('watch/a.txt', 'Bversion');
            await nextEvent('watch/a.txt');
            gate.release();
            await delay(1300);

            assert.deepEqual(actions(events), ['add']);
            assert.equal(events[0].file.stats.contentLength, 8);
        });

        // After d.txt was seen, the next listing misses it (deleted meanwhile) and that poll's
        // scan is held (scanGate) until d.txt exists again with `content`.
        async function oldListingMissed(nodeConfig, content) {
            await loadAwaitNew({ watchDelete: true, pollInterval: '500', ...nodeConfig });
            const events = eventsFor('watch/d.txt');
            share.addFile('watch/d.txt', 'one');
            const t1 = await firstObservation('watch/d.txt');
            const listGate = share.gateOnce('listFilesAndDirectories', 'watch');
            await listGate.reached;
            share.files.delete('watch/d.txt');
            const scanGate = share.gateOnce('getProperties', 'watch/a.txt');
            listGate.release();
            await scanGate.reached;
            share.addFile('watch/d.txt', content);
            return { events, t1, scanGate };
        }

        it('does not report a delete from an old listing when a newer re-check saw the file', async function () {
            this.timeout(8000);
            const { events, t1, scanGate } = await oldListingMissed(
                { stabilityThreshold: '1200' },
                'two',
            );
            await waitUntil(t1 + 1300);
            scanGate.release();
            await waitUntil(t1 + 3200);

            assert.deepEqual(actions(events), ['add']);
        });

        it('keeps the released version as the baseline when an old listing missed the file', async function () {
            this.timeout(8000);
            const { events, t1, scanGate } = await oldListingMissed(
                { watchChange: true, stabilityThreshold: '800' },
                'second',
            );
            // The re-checks see the new version at t1+800 and release it at about t1+1600,
            // while the listing that missed the file is still scanning.
            await waitUntil(t1 + 1800);
            const listsBefore = listCalls();
            scanGate.release();
            // Long enough for a wrong Change from that poll to pass its own stability wait.
            await waitUntil(t1 + 3700);

            assert.ok(listCalls() > listsBefore, 'a newer poll saw the released file');
            assert.deepEqual(actions(events), ['add']);
            assert.equal(events[0].file.stats.contentLength, 6);
        });
    });

    describe('stability re-check, failed polls after a release', function () {
        // Holds the first directory output for `ms`, then fails it (or lets it through); files
        // queued before it keep their own deadline.
        function holdFirstDirectoryOutput(ms, { fail = true } = {}) {
            const output = { held: false };
            interceptOutput(async (write, file) => {
                if (!output.held && file && file.filetype === 'directory') {
                    output.held = true;
                    await delay(ms);
                    if (fail) throw new Error('context store unavailable');
                }
                return write();
            });
            return output;
        }

        // First poll queues a.txt and fails on its directory output. The retry sees a.txt as a
        // directory, but that reply is held until t1 + `replyAt`; a.txt is a file again by then.
        async function oldDirectoryReply(replyAt) {
            await load({
                ...AWAIT,
                filterDirs: true,
                watchDelete: true,
                pollInterval: '250',
                stabilityThreshold: '600',
            });
            holdFirstDirectoryOutput(100);
            const events = eventsFor('watch/a.txt');
            const t1 = await firstObservation('watch/a.txt');
            for (let i = 0; i < 200 && errorLogs().length === 0; i++) await delay(5);
            share.files.delete('watch/a.txt');
            share.addDir('watch/a.txt');
            const gate = share.gateOnce('getProperties', 'watch/a.txt');
            await gate.reached;
            share.dirs.delete('watch/a.txt');
            share.addFile('watch/a.txt', 'version-B');
            await waitUntil(t1 + replyAt);
            const before = events.map((msg) => [msg.file.action, msg.file.filetype]);
            gate.release('as-issued');
            return { events, t1, before };
        }

        it('does not add a file again when the first poll fails after the file was released', async function () {
            this.timeout(6000);
            await load({
                ...AWAIT,
                filterDirs: true,
                pollInterval: '1000',
                stabilityThreshold: '300',
            });
            const output = holdFirstDirectoryOutput(600);
            const events = eventsFor('watch/a.txt');
            const dirEvents = eventsFor('watch/dir');
            await delay(2600);

            assert.equal(output.held, true);
            assert.equal(errorLogs().length, 1);
            assert.deepEqual(actions(events), ['add']);
            assert.deepEqual(actions(dirEvents), ['add']);
        });

        it('reports the delete of a file released before its failed first poll was retried', async function () {
            this.timeout(6000);
            await load({
                ...AWAIT,
                filterDirs: true,
                watchDelete: true,
                pollInterval: '1000',
                stabilityThreshold: '300',
            });
            holdFirstDirectoryOutput(600);
            const events = eventsFor('watch/a.txt');
            await nextEvent('watch/a.txt');
            share.files.delete('watch/a.txt');
            await delay(1800);

            assert.deepEqual(actions(events), ['add', 'delete']);
        });

        // A new file b.txt is released while the poll that found it holds a failing directory
        // output; then `then` runs before that poll is retried.
        for (const [title, nodeConfig, then, expected] of [
            [
                'does not add a new file again when a later poll fails after the file was released',
                {},
                () => {},
                [['add', 1]],
            ],
            [
                'reports a Change, not a second Add, when a released file changed before the retry',
                { watchChange: true },
                () => share.addFile('watch/b.txt', 'b2'),
                [
                    ['add', 1],
                    ['change', 2],
                ],
            ],
            [
                'reports the delete of a new file released before its failed poll was retried',
                { watchDelete: true },
                () => share.files.delete('watch/b.txt'),
                [
                    ['add', 1],
                    ['delete', null],
                ],
            ],
        ]) {
            it(title, async function () {
                this.timeout(6000);
                await loadAwaitNew({ filterDirs: true, stabilityThreshold: '300', ...nodeConfig });
                const output = holdFirstDirectoryOutput(600);
                const events = eventsFor('watch/b.txt');
                share.addFile('watch/b.txt', 'b');
                share.addDir('watch/c');
                const t1 = await firstObservation('watch/b.txt');
                await nextEvent('watch/b.txt');
                then();
                await waitUntil(t1 + 2400);

                assert.equal(output.held, true);
                assert.deepEqual(
                    events.map((msg) => [
                        msg.file.action,
                        msg.file.stats && msg.file.stats.contentLength,
                    ]),
                    expected,
                );
            });
        }

        for (const [title, replyAt, releasedBefore] of [
            ['keeps the released file, not an older directory reply, as the baseline', 1300, true],
            // The re-check at t1+600 has seen the file; it is released at t1+1200.
            [
                'reports no directory delete when an older directory reply lands before the release',
                900,
                false,
            ],
        ]) {
            it(title, async function () {
                this.timeout(6000);
                const { events, t1, before } = await oldDirectoryReply(replyAt);
                assert.deepEqual(
                    before,
                    releasedBefore ? [['add', 'file']] : [],
                    'fixture: released before the old reply arrives, or not',
                );
                await waitUntil(t1 + 2600);

                assert.deepEqual(
                    events.map((msg) => [msg.file.action, msg.file.filetype]),
                    [['add', 'file']],
                );
            });
        }

        it('reports a later delete with the released type, not an older directory reply', async function () {
            this.timeout(6000);
            const { events, t1, before } = await oldDirectoryReply(1300);
            assert.deepEqual(before, [['add', 'file']], 'fixture: released before the old reply');
            await waitUntil(t1 + 1500);
            share.files.delete('watch/a.txt');
            await waitUntil(t1 + 2300);

            assert.deepEqual(
                events.map((msg) => [msg.file.action, msg.file.filetype]),
                [
                    ['add', 'file'],
                    ['delete', 'file'],
                ],
            );
        });

        // x.txt changes after the poll that found it saw it; its re-checks release that version
        // at about t1+600, while the poll still writes outputs until about t1+1200.
        for (const [title, nodeConfig, deleteAt, until, expected] of [
            [
                'keeps a release that lands while its poll is still writing outputs',
                { watchChange: true },
                null,
                2900,
                [['add', 3]],
            ],
            [
                'reports one delete for a file released while its poll was writing outputs',
                { watchDelete: true },
                1300,
                2600,
                [
                    ['add', 3],
                    ['delete', null],
                ],
            ],
        ]) {
            it(title, async function () {
                this.timeout(6000);
                await loadAwaitNew({ filterDirs: true, stabilityThreshold: '300', ...nodeConfig });
                holdFirstDirectoryOutput(1200, { fail: false });
                const events = eventsFor('watch/x.txt');
                share.addFile('watch/x.txt', 'one');
                share.addDir('watch/y');
                const t1 = await firstObservation('watch/x.txt');
                await delay(50);
                share.addFile('watch/x.txt', 'two');
                if (deleteAt) {
                    await waitUntil(t1 + deleteAt);
                    share.files.delete('watch/x.txt');
                }
                await waitUntil(t1 + until);

                assert.deepEqual(
                    events.map((msg) => [
                        msg.file.action,
                        msg.file.stats && msg.file.stats.contentLength,
                    ]),
                    expected,
                );
            });
        }

        it("follows a release that lands during a delete output with that file's delete", async function () {
            this.timeout(6000);
            await loadAwaitNew({ watchDelete: true, stabilityThreshold: '600' });
            let deletes = 0;
            let secondDeleteStarted;
            const secondDelete = new Promise((resolve) => (secondDeleteStarted = resolve));
            let finishDelete;
            const deleteHeld = new Promise((resolve) => (finishDelete = resolve));
            interceptOutput(async (write, file) => {
                if (file.action === 'delete' && file.path === 'watch/a.txt') {
                    deletes += 1;
                    if (deletes === 1) {
                        // b's re-check is issued meanwhile, before this poll fails: a failed
                        // poll would hold it until the retry itself starts.
                        await delay(700);
                        throw new Error('context store unavailable');
                    }
                    secondDeleteStarted();
                    await deleteHeld;
                }
                return write();
            });
            const events = eventsFor('watch/b.txt');
            share.files.delete('watch/a.txt');
            share.addFile('watch/b.txt', 'b');
            await firstObservation('watch/b.txt');
            const gate = share.gateOnce('getProperties', 'watch/b.txt');
            await gate.reached; // b's re-check
            const listsAtCheck = listCalls();
            share.files.delete('watch/b.txt');
            await secondDelete; // the retry saw b missing and is writing a.txt's delete
            assert.equal(errorLogs().length, 1, 'fixture: the poll that found b failed');
            assert.equal(listCalls(), listsAtCheck + 1, 'fixture: the re-check preceded the retry');
            gate.release('as-issued');
            await delay(100);
            finishDelete();
            await delay(300);

            assert.deepEqual(actions(events), ['add', 'delete']);
        });

        it('ignores an older retry observation of a file released meanwhile', async function () {
            this.timeout(6000);
            await load({
                ...AWAIT,
                filterDirs: true,
                watchChange: true,
                pollInterval: '250',
                stabilityThreshold: '600',
            });
            const output = holdFirstDirectoryOutput(100);
            const events = eventsFor('watch/a.txt');
            const t1 = await firstObservation('watch/a.txt');
            for (let i = 0; i < 200 && errorLogs().length === 0; i++) await delay(5);
            const gate = share.gateOnce('getProperties', 'watch/a.txt');
            await gate.reached; // the retry's request, issued before the change below
            share.setFileProperties('watch/a.txt', { etag: 'version-2' });
            await waitUntil(t1 + 1300);
            gate.release('as-issued');
            await waitUntil(t1 + 3000);

            assert.equal(output.held, true);
            assert.deepEqual(actions(events), ['add']);
            assert.equal(events[0].file.stats.etag, 'version-2');
        });
    });

    describe('output order', function () {
        // Holds the Add's output write until t1+1500 (then fails it when `error` is given), while
        // a Change to the same file is decided at about t1+1050. Records each write's times.
        async function slowFirstWrite(error) {
            await load({
                ...AWAIT,
                watchChange: true,
                pollInterval: '250',
                stabilityThreshold: '300',
            });
            const writes = [];
            interceptOutput(async (write, file) => {
                const entry = { action: file.action, started: Date.now() };
                writes.push(entry);
                try {
                    if (writes.length === 1) {
                        await waitUntil(t1 + 1500);
                        if (error) throw error;
                    }
                    return await write();
                } finally {
                    entry.finished = Date.now();
                }
            });
            const events = eventsFor('watch/a.txt');
            const t1 = await firstObservation('watch/a.txt');
            await waitUntil(t1 + 600);
            share.addFile('watch/a.txt', 'aa');
            return { events, writes, t1 };
        }

        for (const [title, error, expected] of [
            [
                'writes and sends a later event only after an earlier slow output write',
                undefined,
                ['add', 'change'],
            ],
            [
                'reports a failed output write and delivers the next event after it',
                new Error('context store unavailable'),
                ['change'],
            ],
        ]) {
            it(title, async function () {
                this.timeout(6000);
                const { events, writes, t1 } = await slowFirstWrite(error);
                await waitUntil(t1 + 2200);

                assert.deepEqual(actions(events), expected);
                assert.deepEqual(
                    writes.map((write) => write.action),
                    ['add', 'change'],
                );
                assert.ok(writes[1].started >= writes[0].finished, 'the Change waited for the Add');
                const reported = errorLogs().filter(
                    (entry) => entry.msg && entry.msg.message === 'context store unavailable',
                );
                assert.equal(reported.length, error ? 1 : 0);
            });
        }

        it('starts no queued output write after close', async function () {
            this.timeout(6000);
            const { events, writes, t1 } = await slowFirstWrite();
            await waitUntil(t1 + 1250);
            await helper.unload();
            await waitUntil(t1 + 1800);

            assert.deepEqual(
                writes.map((write) => write.action),
                ['add'],
            );
            assert.deepEqual(events, []);
        });
    });

    describe('stability re-check, long thresholds', function () {
        const MAX_TIMER = 2147483647;
        const LONG = 3000000000;

        it('does not release at once when the threshold exceeds the timer range', async function () {
            const requested = recordWatchTimers();
            await load({ ...AWAIT, stabilityThreshold: String(LONG) });
            assert.deepEqual(await collect(helper, 'out', 300), []);
            assert.ok(requested.length > 0);
            for (const { ms } of requested) assert.ok(ms <= MAX_TIMER, `delay ${ms}`);
        });

        it('waits out the whole threshold in timer-range segments', async function () {
            // Holds this module's timers of at least 1e6 ms; fire() runs one with the clock moved
            // forward by the delays fired so far.
            const held = [];
            let elapsed = 0;
            patchWatchTimers((setTimer, callback, ms, ...args) => {
                if (ms < 1e6) return setTimer(callback, ms, ...args);
                held.push({ ms, callback });
                return setTimer(() => {}, 0);
            });
            function fire(timer) {
                const now = Date.now;
                elapsed += timer.ms;
                Date.now = () => now() + elapsed;
                try {
                    timer.callback();
                } finally {
                    Date.now = now;
                }
            }

            await load({ ...AWAIT, stabilityThreshold: String(LONG) });
            const events = eventsFor('watch/a.txt');
            for (let i = 0; i < 100 && held.length === 0; i++) await delay(5);
            assert.deepEqual(
                held.map((timer) => timer.ms),
                [MAX_TIMER],
            );

            fire(held[0]);
            await delay(50);
            assert.equal(events.length, 0, 'not released after the first segment');
            assert.equal(held.length, 2);
            const rest = held[1].ms;
            assert.ok(rest <= LONG - MAX_TIMER && rest > LONG - MAX_TIMER - 1000, `rest ${rest}`);

            fire(held[1]);
            await delay(50);
            assert.equal(events.length, 1);
            assert.equal(held.length, 2);
        });
    });

    describe('poll failure backoff', function () {
        it('reports a failed poll once, doubles the delay up to 60 s until a poll succeeds, and reports a new outage', async function () {
            const requested = compressWatchTimers();
            failPolls(10);
            await load({ ignoreInitial: true });
            await delay(150);
            assert.deepEqual(
                requested.slice(0, 11),
                [250, 500, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 250],
            );
            assert.equal(errorLogs().length, 1);

            failPolls(1);
            await delay(100);
            assert.equal(errorLogs().length, 2, 'a new outage is reported again');
        });

        it('never retries faster than a poll interval above the cap', async function () {
            const requested = compressWatchTimers();
            failPolls(3);
            await load({ ignoreInitial: true, pollInterval: '70000' });
            await delay(100);
            assert.deepEqual(requested.slice(0, 4), [70000, 70000, 70000, 70000]);
        });

        it('treats a poll whose output write keeps failing as one continuing outage', async function () {
            const requested = compressWatchTimers();
            await load({ ignoreInitial: true });
            await delay(20);
            interceptOutput(async () => {
                throw new Error('context store unavailable');
            });
            const before = requested.length;
            share.addFile('watch/out.txt', 'o');
            await delay(150);

            assert.deepEqual(requested.slice(before, before + 4), [250, 500, 1000, 2000]);
            assert.equal(errorLogs().length, 1);
        });
    });

    it('clamps pollInterval to 250ms while preserving a zero stabilityThreshold', async function () {
        await load({ pollInterval: '100', stabilityThreshold: '0', awaitWriteFinish: true });

        const node = helper.getNode('n1');
        assert.equal(node.pollInterval, 250);
        assert.equal(node.stabilityThreshold, 0);
    });
});
