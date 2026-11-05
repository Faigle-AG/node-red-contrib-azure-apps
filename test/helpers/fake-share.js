'use strict';

// Offline, in-memory stand-in for the @azure/storage-file-share clients used by the
// storage nodes. Paths are share-relative and '/'-joined; '' is the share root.
// Only the client methods the nodes call are implemented. No network, no credentials.

const crypto = require('crypto');

// Fake credential material in every properties result's `_response`, as the real SDK exposes it:
// @azure/storage-file-share 12.32 returns `_response` as an ordinary enumerable property holding
// the request URL (with the SAS) and headers (with the bearer token). A node that emits the raw
// result leaks these strings (SEC-AZST-01).
const FAKE_SAS_SIGNATURE = 'FAKESHARESIGNATURE0001';
const FAKE_BEARER_TOKEN = 'fake-share-bearer-token-0001';

function sdkResponse(share, itemPath, parsedHeaders) {
    return {
        status: 200,
        parsedHeaders,
        request: {
            method: 'HEAD',
            url: `https://fake.file.core.windows.net/${share.name}/${itemPath}?sv=2024-11-04&sig=${FAKE_SAS_SIGNATURE}`,
            headers: { authorization: `Bearer ${FAKE_BEARER_TOKEN}` },
        },
    };
}

function restError(statusCode, code) {
    const err = new Error(`Fake Azure Files error: ${code}`);
    err.name = 'RestError';
    err.statusCode = statusCode;
    err.code = code;
    return err;
}

function abortError() {
    const err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    return err;
}

function joinPath(base, name) {
    return base ? `${base}/${name}` : name;
}

function parentOf(itemPath) {
    const index = itemPath.lastIndexOf('/');
    return index === -1 ? '' : itemPath.slice(0, index);
}

class FakeShare {
    constructor(name) {
        this.name = name;
        this.dirs = new Set(['']);
        this.files = new Map();
        this.calls = [];
        this.faults = [];
        this.faultHits = [];
        this.gates = [];
        // The abortSignal each read call carried, as { method, path, signal }.
        this.signals = [];
        // Every read call started, as { method, path }, including those refused for an aborted
        // signal (which are not in `calls`, as nothing was sent).
        this.attempts = [];
        // Listings are delivered in pages of this size; each further page is a recorded request.
        this.pageSize = Infinity;
        // byPage(): start with an empty page that still has a continuation token, as Azure may.
        this.emptyFirstPage = false;
        this.rootDirectoryClient = new FakeDirectoryClient(this, '');
    }

    // Test setup helpers -------------------------------------------------------------

    addDir(dirPath) {
        const segments = dirPath.split('/').filter(Boolean);
        let current = '';
        for (const segment of segments) {
            current = joinPath(current, segment);
            this.dirs.add(current);
        }
        return this;
    }

    addFile(filePath, content, properties = {}) {
        this.addDir(parentOf(filePath));
        this.files.set(filePath, {
            data: Buffer.from(content),
            contentType: properties.contentType,
            metadata: properties.metadata,
            etag: crypto.randomUUID(),
            lastModified: new Date(),
        });
        return this;
    }

    // Merge `properties` into what getProperties() returns for this file (e.g. fileLastWriteOn).
    setFileProperties(filePath, properties) {
        const entry = this.files.get(filePath);
        entry.overrides = { ...entry.overrides, ...properties };
        return this;
    }

    readFile(filePath) {
        const entry = this.files.get(filePath);
        return entry ? entry.data.toString() : undefined;
    }

    // Fail the next call of `method` on `itemPath` (or any path when omitted) with `error`.
    failOnce(method, itemPath, error) {
        this.faults.push({ method, itemPath, error });
        return this;
    }

    // Hold the next call of `method` on `itemPath` (or any path) until release(outcome?) is called.
    // Every client method can be held; the hold applies after the call is recorded.
    // An Error outcome fails the call; 'as-issued' makes getProperties answer with the properties
    // the file had when the call arrived. `reached` resolves when that call arrives.
    gateOnce(method, itemPath) {
        let release;
        let notifyReached;
        const released = new Promise((resolve) => (release = resolve));
        const reached = new Promise((resolve) => (notifyReached = resolve));
        this.gates.push({ method, itemPath, released, notifyReached });
        return { reached, release: (outcome) => release(outcome) };
    }

    mutations() {
        const mutating = [
            'create',
            'createIfNotExists',
            'deleteIfExists',
            'uploadData',
            'uploadRange',
            'resize',
            'rename',
        ];
        return this.calls.filter((call) => mutating.includes(call.method));
    }

    // Internal ------------------------------------------------------------------------

    record(method, itemPath) {
        this.calls.push({ method, path: itemPath, at: Date.now() });
        const index = this.faults.findIndex(
            (fault) =>
                fault.method === method &&
                (fault.itemPath === undefined || fault.itemPath === itemPath),
        );
        if (index !== -1) {
            const [fault] = this.faults.splice(index, 1);
            this.faultHits.push({ method, path: itemPath, at: Date.now() });
            throw fault.error;
        }
    }

    // A held call fails with an AbortError when its abortSignal aborts, as the SDK's calls do.
    async passGate(method, itemPath, abortSignal) {
        const index = this.gates.findIndex(
            (gate) =>
                gate.method === method &&
                (gate.itemPath === undefined || gate.itemPath === itemPath),
        );
        if (index === -1) return;
        const [gate] = this.gates.splice(index, 1);
        gate.notifyReached();
        const aborted = new Promise((resolve) => {
            if (abortSignal) abortSignal.addEventListener('abort', resolve, { once: true });
        });
        const outcome = await Promise.race([gate.released, aborted.then(() => abortError())]);
        if (outcome instanceof Error) throw outcome;
        return outcome;
    }

    // Records a read call's start. A call whose abortSignal is already aborted then fails at once
    // and sends nothing, as the SDK's calls do, so it is not recorded in `calls`.
    attempt(method, itemPath, abortSignal) {
        this.attempts.push({ method, path: itemPath });
        if (abortSignal && abortSignal.aborted) throw abortError();
    }

    recordSignal(method, itemPath, options) {
        this.signals.push({ method, path: itemPath, signal: options && options.abortSignal });
    }

    requireParent(itemPath) {
        if (!this.dirs.has(parentOf(itemPath))) throw restError(404, 'ParentNotFound');
    }

    touch(entry) {
        entry.etag = crypto.randomUUID();
        entry.lastModified = new Date();
    }

    moveTree(fromPath, toPath, replaceIfExists) {
        this.requireParent(toPath);
        if (!replaceIfExists && (this.dirs.has(toPath) || this.files.has(toPath))) {
            throw restError(409, 'ResourceAlreadyExists');
        }

        const remap = (itemPath) =>
            itemPath === fromPath ? toPath : toPath + itemPath.slice(fromPath.length);
        const inTree = (itemPath) => itemPath === fromPath || itemPath.startsWith(fromPath + '/');

        for (const dirPath of [...this.dirs].filter(inTree)) {
            this.dirs.delete(dirPath);
            this.dirs.add(remap(dirPath));
        }
        for (const [filePath, entry] of [...this.files].filter(([key]) => inTree(key))) {
            this.files.delete(filePath);
            this.files.set(remap(filePath), entry);
        }
    }
}

class FakeDirectoryClient {
    constructor(share, dirPath) {
        this.share = share;
        this.path = dirPath;
    }

    getDirectoryClient(name) {
        return new FakeDirectoryClient(this.share, joinPath(this.path, name));
    }

    getFileClient(name) {
        return new FakeFileClient(this.share, joinPath(this.path, name));
    }

    async exists() {
        this.share.record('exists', this.path);
        await this.share.passGate('exists', this.path);
        return this.share.dirs.has(this.path);
    }

    async create(options = {}) {
        this.share.record('create', this.path);
        this.share.recordSignal('create', this.path, options);
        await this.share.passGate('create', this.path, options.abortSignal);
        this.share.requireParent(this.path);
        if (this.share.dirs.has(this.path)) throw restError(409, 'ResourceAlreadyExists');
        this.share.dirs.add(this.path);
        return { succeeded: true };
    }

    async createIfNotExists(options = {}) {
        this.share.record('createIfNotExists', this.path);
        this.share.recordSignal('createIfNotExists', this.path, options);
        await this.share.passGate('createIfNotExists', this.path, options.abortSignal);
        if (this.share.dirs.has(this.path)) return { succeeded: false };
        this.share.requireParent(this.path);
        this.share.dirs.add(this.path);
        return { succeeded: true };
    }

    async deleteIfExists(options = {}) {
        this.share.record('deleteIfExists', this.path);
        this.share.recordSignal('deleteIfExists', this.path, options);
        await this.share.passGate('deleteIfExists', this.path, options.abortSignal);
        if (!this.share.dirs.has(this.path)) return { succeeded: false };
        const prefix = this.path + '/';
        const hasChildren =
            [...this.share.dirs].some((dirPath) => dirPath.startsWith(prefix)) ||
            [...this.share.files.keys()].some((filePath) => filePath.startsWith(prefix));
        if (hasChildren) throw restError(409, 'DirectoryNotEmpty');
        this.share.dirs.delete(this.path);
        return { succeeded: true };
    }

    async getProperties(options = {}) {
        this.share.attempt('getProperties', this.path, options.abortSignal);
        this.share.record('getProperties', this.path);
        const issued = this.share.dirs.has(this.path) ? this.properties() : null;
        this.share.recordSignal('getProperties', this.path, options);
        const outcome = await this.share.passGate('getProperties', this.path, options.abortSignal);
        return outcome === 'as-issued' && issued ? issued : this.properties();
    }

    properties() {
        if (!this.share.dirs.has(this.path)) throw restError(404, 'ResourceNotFound');
        const properties = {
            etag: `dir:${this.path}`,
            lastModified: new Date(0),
            fileAttributes: 'Directory',
        };
        return { ...properties, _response: sdkResponse(this.share, this.path, properties) };
    }

    async rename(destinationPath, options = {}) {
        this.share.record('rename', this.path);
        this.share.recordSignal('rename', this.path, options);
        await this.share.passGate('rename', this.path, options.abortSignal);
        if (!this.share.dirs.has(this.path)) throw restError(404, 'ResourceNotFound');
        this.share.moveTree(this.path, destinationPath, options.replaceIfExists === true);
        return { destinationDirectoryClient: new FakeDirectoryClient(this.share, destinationPath) };
    }

    // The directory's children, sorted by name, as { kind, name[, properties] }.
    children() {
        const share = this.share;
        const dirPath = this.path;
        const prefix = dirPath ? dirPath + '/' : '';
        const isChild = (itemPath) =>
            itemPath !== dirPath &&
            itemPath.startsWith(prefix) &&
            !itemPath.slice(prefix.length).includes('/');

        return [
            ...[...share.dirs].filter(isChild).map((itemPath) => ({
                kind: 'directory',
                name: itemPath.slice(prefix.length),
            })),
            ...[...share.files.keys()].filter(isChild).map((itemPath) => ({
                kind: 'file',
                name: itemPath.slice(prefix.length),
                properties: { contentLength: share.files.get(itemPath).data.length },
            })),
        ].sort((a, b) => a.name.localeCompare(b.name));
    }

    listFilesAndDirectories(options = {}) {
        const share = this.share;
        const dirPath = this.path;
        const directory = this;
        share.recordSignal('listFilesAndDirectories', dirPath, options);
        const iterator = (async function* () {
            share.attempt('listFilesAndDirectories', dirPath, options.abortSignal);
            share.record('listFilesAndDirectories', dirPath);
            await share.passGate('listFilesAndDirectories', dirPath, options.abortSignal);
            if (!share.dirs.has(dirPath)) throw restError(404, 'ResourceNotFound');

            const items = directory.children();

            for (let index = 0; index < items.length; index++) {
                if (index > 0 && index % share.pageSize === 0) {
                    share.attempt('listFilesAndDirectories:page', dirPath, options.abortSignal);
                    share.record('listFilesAndDirectories:page', dirPath);
                    await share.passGate(
                        'listFilesAndDirectories:page',
                        dirPath,
                        options.abortSignal,
                    );
                }
                yield items[index];
            }
        })();

        // Pages as the SDK's byPage() gives them: { segment: { fileItems, directoryItems },
        // continuationToken }, the token empty on the last page. Each page is one request: the
        // first recorded as 'listFilesAndDirectories', later ones as 'listFilesAndDirectories:page'.
        iterator.byPage = () =>
            (async function* () {
                let pages;
                for (let index = 0; ; index++) {
                    const method =
                        index === 0 ? 'listFilesAndDirectories' : 'listFilesAndDirectories:page';
                    share.attempt(method, dirPath, options.abortSignal);
                    share.record(method, dirPath);
                    await share.passGate(method, dirPath, options.abortSignal);
                    if (!pages) {
                        if (!share.dirs.has(dirPath)) throw restError(404, 'ResourceNotFound');
                        const items = directory.children();
                        const size = Number.isFinite(share.pageSize)
                            ? share.pageSize
                            : items.length;
                        pages = [];
                        for (let start = 0; start < items.length; start += size) {
                            pages.push(items.slice(start, start + size));
                        }
                        if (pages.length === 0) pages.push([]);
                        if (share.emptyFirstPage) pages.unshift([]);
                    }
                    const page = pages[index];
                    const last = index === pages.length - 1;
                    const strip = ({ kind, ...item }) => (void kind, item);
                    yield {
                        segment: {
                            fileItems: page.filter((item) => item.kind === 'file').map(strip),
                            directoryItems: page
                                .filter((item) => item.kind === 'directory')
                                .map(strip),
                        },
                        continuationToken: last ? '' : `page-${index + 1}`,
                    };
                    if (last) return;
                }
            })();

        return iterator;
    }
}

class FakeFileClient {
    constructor(share, filePath) {
        this.share = share;
        this.path = filePath;
    }

    entry() {
        const entry = this.share.files.get(this.path);
        if (!entry) throw restError(404, 'ResourceNotFound');
        return entry;
    }

    async exists(options = {}) {
        this.share.attempt('exists', this.path, options.abortSignal);
        this.share.record('exists', this.path);
        this.share.recordSignal('exists', this.path, options);
        await this.share.passGate('exists', this.path, options.abortSignal);
        return this.share.files.has(this.path);
    }

    async getProperties(options = {}) {
        this.share.attempt('getProperties', this.path, options.abortSignal);
        this.share.record('getProperties', this.path);
        const issued = this.share.files.has(this.path) ? this.properties() : null;
        this.share.recordSignal('getProperties', this.path, options);
        const outcome = await this.share.passGate('getProperties', this.path, options.abortSignal);
        return outcome === 'as-issued' && issued ? issued : this.properties();
    }

    properties() {
        const entry = this.entry();
        const properties = {
            contentLength: entry.data.length,
            contentType: entry.contentType,
            metadata: entry.metadata,
            etag: entry.etag,
            lastModified: entry.lastModified,
            fileAttributes: 'Archive',
            ...entry.overrides,
        };
        return { ...properties, _response: sdkResponse(this.share, this.path, properties) };
    }

    async downloadToBuffer(offset = 0, count, options = {}) {
        this.share.attempt('downloadToBuffer', this.path, options.abortSignal);
        this.share.record('downloadToBuffer', this.path);
        this.share.recordSignal('downloadToBuffer', this.path, options);
        await this.share.passGate('downloadToBuffer', this.path, options.abortSignal);
        const entry = this.entry();
        const end = count === undefined ? entry.data.length : offset + count;
        return Buffer.from(entry.data.subarray(offset, end));
    }

    async uploadData(buffer, options = {}) {
        this.share.record('uploadData', this.path);
        this.share.recordSignal('uploadData', this.path, options);
        await this.share.passGate('uploadData', this.path, options.abortSignal);
        this.share.requireParent(this.path);
        this.share.files.set(this.path, {
            data: Buffer.from(buffer),
            etag: crypto.randomUUID(),
            lastModified: new Date(),
        });
        return {};
    }

    async create(size, options = {}) {
        this.share.record('create', this.path);
        this.share.recordSignal('create', this.path, options);
        await this.share.passGate('create', this.path, options.abortSignal);
        this.share.requireParent(this.path);
        const headers = options.fileHttpHeaders || {};
        this.share.files.set(this.path, {
            data: Buffer.alloc(size),
            contentType: headers.fileContentType,
            metadata: options.metadata,
            etag: crypto.randomUUID(),
            lastModified: new Date(),
        });
        return {};
    }

    async uploadRange(buffer, offset, count, options = {}) {
        this.share.record('uploadRange', this.path);
        this.share.recordSignal('uploadRange', this.path, options);
        await this.share.passGate('uploadRange', this.path, options.abortSignal);
        const entry = this.entry();
        if (offset + count > entry.data.length) throw restError(416, 'InvalidRange');
        Buffer.from(buffer).copy(entry.data, offset, 0, count);
        this.share.touch(entry);
        return {};
    }

    async resize(size, options = {}) {
        this.share.record('resize', this.path);
        this.share.recordSignal('resize', this.path, options);
        await this.share.passGate('resize', this.path, options.abortSignal);
        const entry = this.entry();
        const resized = Buffer.alloc(size);
        entry.data.copy(resized, 0, 0, Math.min(size, entry.data.length));
        entry.data = resized;
        this.share.touch(entry);
        return {};
    }

    async deleteIfExists(options = {}) {
        this.share.record('deleteIfExists', this.path);
        this.share.recordSignal('deleteIfExists', this.path, options);
        await this.share.passGate('deleteIfExists', this.path, options.abortSignal);
        return { succeeded: this.share.files.delete(this.path) };
    }

    async rename(destinationPath, options = {}) {
        this.share.record('rename', this.path);
        this.share.recordSignal('rename', this.path, options);
        await this.share.passGate('rename', this.path, options.abortSignal);
        this.entry();
        this.share.moveTree(this.path, destinationPath, options.replaceIfExists === true);
        return { destinationFileClient: new FakeFileClient(this.share, destinationPath) };
    }
}

class FakeShareServiceClient {
    constructor() {
        this.shares = new Map();
        this.requestedShares = [];
    }

    share(name) {
        if (!this.shares.has(name)) this.shares.set(name, new FakeShare(name));
        return this.shares.get(name);
    }

    getShareClient(name) {
        this.requestedShares.push(name);
        return this.share(name);
    }
}

// Node-RED module that registers a stub `azure-file-config` whose getClient() returns
// the given fake service. Load it alongside the node under test. With `options.timeoutMs`, it also
// reports that request timeout, as the real configuration's getRequestTimeoutMs() does.
function fakeConfigNode(service, options = {}) {
    return function (RED) {
        function FakeAzureFilesConfigNode(config) {
            RED.nodes.createNode(this, config);
            this.getClient = () => service;
            if (options.timeoutMs !== undefined) {
                this.getRequestTimeoutMs = () => options.timeoutMs;
            }
        }
        RED.nodes.registerType('azure-file-config', FakeAzureFilesConfigNode);
    };
}

// Loads node n1 (`worker` holds its type and settings, wired to helper node `out`) on share
// 'share' of the fake service, with `modules` registered and `extraNodes` in the same tab.
function loadOnFakeShare(helper, service, modules, worker, extraNodes = []) {
    return helper.load(
        [fakeConfigNode(service), ...modules],
        [
            { id: 'f1', type: 'tab' },
            { id: 'cfg', type: 'azure-file-config' },
            {
                id: 'n1',
                z: 'f1',
                config: 'cfg',
                shareName: 'share',
                shareNameType: 'str',
                wires: [['out']],
                ...worker,
            },
            { id: 'out', z: 'f1', type: 'helper' },
            ...extraNodes.map((node) => ({ z: 'f1', ...node })),
        ],
    );
}

module.exports = {
    FakeShareServiceClient,
    fakeConfigNode,
    loadOnFakeShare,
    restError,
    FAKE_SAS_SIGNATURE,
    FAKE_BEARER_TOKEN,
};
