'use strict';

// Shared input and request hardening and share-client helpers for the Azure Files storage nodes
// (SEC-AZST-*). Pure helpers: no SDK, filesystem, process or network access, and no require.

const MIB = 1024 * 1024;

// Defaults of the configurable limits. 0 always means "no limit".
const DEFAULTS = {
    timeoutMs: 300000, // per storage request (file-config)
    maxFileSize: 100, // MiB per read (file-read)
    maxWatchItems: 10000, // entries per poll (directory-watch)
    maxListItems: 100000, // entries per list (directory-action)
    maxDepth: 64, // directory levels below the start of a recursive delete or copy
};

// The getProperties() fields a node may emit as `stats`. Everything else, above all the SDK's
// enumerable `_response` (request URL with a SAS, request headers with the bearer token), is
// dropped (SEC-AZST-01). `copySource` is left out as well: it is a URL that can carry a SAS.
const STAT_FIELDS = [
    'contentLength',
    'contentType',
    'contentEncoding',
    'contentLanguage',
    'contentDisposition',
    'cacheControl',
    'contentMD5',
    'etag',
    'lastModified',
    'metadata',
    'fileType',
    'fileAttributes',
    'fileCreatedOn',
    'fileLastWriteOn',
    'fileChangeOn',
    'filePermissionKey',
    'fileId',
    'fileParentId',
    'isServerEncrypted',
    'leaseDuration',
    'leaseState',
    'leaseStatus',
    'copyId',
    'copyStatus',
    'copyStatusDescription',
    'copyProgress',
    'copyCompletedOn',
    'fileMode',
    'owner',
    'group',
    'linkCount',
    'nfsFileType',
    'posixProperties',
];

function createError(message, code, cause) {
    const err = new Error(message);
    if (code) err.code = code;
    if (cause) err.cause = cause;
    return err;
}

// A copy of the allowlisted property fields; plain objects (metadata, POSIX properties) are
// copied one level deep.
function pickStats(properties) {
    if (!properties || typeof properties !== 'object') return null;
    const stats = {};
    for (const key of STAT_FIELDS) {
        const value = properties[key];
        if (value === undefined) continue;
        stats[key] =
            value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
                ? { ...value }
                : value;
    }
    return stats;
}

// Azure Files never allows these in a file or directory name ('/' is the separator): " \ : | < >
// * ? and the control characters. '?' would also start a query string in the SDK's rename URL
// (SEC-AZST-03).
function hasInvalidNameCharacter(segment) {
    for (const char of segment) {
        const code = char.charCodeAt(0);
        if (code < 0x20 || code === 0x7f || '"\\:|<>*?'.includes(char)) return true;
    }
    return false;
}

// Checks the segments of an already normalized ('/'-joined, no empty segments) path.
function assertValidNames(normalized, label) {
    if (!normalized) return;
    for (const segment of normalized.split('/')) {
        if (hasInvalidNameCharacter(segment)) {
            throw createError(
                `${label} contains a character Azure Files does not allow in names ` +
                    '(" \\ : | < > * ? or a control character)',
                'INVALID_PATH',
            );
        }
    }
}

// Share names are DNS labels (letters, digits, hyphens). Anything else, such as '..', '/', '?'
// or '#', could change the request URL, so it is refused before a client exists.
function validateShareName(value) {
    const name = typeof value === 'string' ? value.trim() : String(value);
    if (!/^[A-Za-z0-9-]+$/.test(name)) {
        throw createError(
            'Share name may contain only letters, digits and hyphens',
            'INVALID_SHARE_NAME',
        );
    }
    return name;
}

// The optional base directory (SEC-AZST-05), normalized like a path. '' means the whole share.
function normalizeBaseDirectory(value) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') {
        throw createError('Base directory must be a string', 'INVALID_CONFIGURATION');
    }
    const normalized = value
        .trim()
        .replace(/\\/g, '/')
        .split('/')
        .filter((part) => part !== '')
        .join('/');
    const segments = normalized ? normalized.split('/') : [];
    if (
        segments.some(
            (segment) => segment === '.' || segment === '..' || hasInvalidNameCharacter(segment),
        )
    ) {
        throw createError(
            'Base directory must be a share path without . or .. segments or characters ' +
                'Azure Files does not allow',
            'INVALID_CONFIGURATION',
        );
    }
    return normalized;
}

// With a base directory, a path must lie below it; `allowBase` also accepts the base itself.
// The comparison is exact (case-sensitive): it never accepts a path that Azure could resolve
// outside the base, at the price of refusing a differently cased spelling of it.
function assertInsideBase(itemPath, base, label, { allowBase = false } = {}) {
    if (!base) return;
    if (itemPath === base ? allowBase : itemPath.startsWith(`${base}/`)) return;
    throw createError(
        `${label} is outside the base directory '${base}'${allowBase ? '' : ' or is the base directory itself'}`,
        'PATH_OUTSIDE_BASE',
    );
}

// A configured limit: blank or missing selects the default; otherwise a non-negative number
// (an integer unless `fractional`); 0 means no limit.
function parseLimit(value, fallback, label, { fractional = false } = {}) {
    if (value === undefined || value === null || String(value).trim() === '') return fallback;
    const number = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(number) || number < 0 || (!fractional && !Number.isInteger(number))) {
        throw createError(
            `${label} must be a non-negative ${fractional ? 'number' : 'integer'} (0 = no limit)`,
            'INVALID_CONFIGURATION',
        );
    }
    return number;
}

function maxFileSizeBytes(value) {
    return Math.floor(
        parseLimit(value, DEFAULTS.maxFileSize, 'Max file size', { fractional: true }) * MIB,
    );
}

// The request timeout of the node's Azure Files configuration; configurations without one (older
// or test stand-ins) get the default.
function requestTimeoutMs(configNode) {
    if (configNode && typeof configNode.getRequestTimeoutMs === 'function') {
        return configNode.getRequestTimeoutMs();
    }
    return DEFAULTS.timeoutMs;
}

function timeoutError(timeoutMs, cause) {
    return createError(
        `Azure Files request did not complete within ${timeoutMs} ms`,
        'TIMEOUT',
        cause,
    );
}

// An abort controller that follows `closeSignal` (if given) until release(); the caller aborts
// it at a deadline. Listeners and timers never outlive the request.
function followClose(closeSignal) {
    const controller = new AbortController();
    const onClose = () => controller.abort();
    if (closeSignal) {
        if (closeSignal.aborted) controller.abort();
        else closeSignal.addEventListener('abort', onClose, { once: true });
    }
    return {
        controller,
        release() {
            if (closeSignal) closeSignal.removeEventListener('abort', onClose);
        },
    };
}

// Runs one SDK call with an abort signal that fires at the request deadline (SEC-AZST-08) or,
// when `closeSignal` is given, on close. A call that outlives the deadline fails with TIMEOUT.
// Without a deadline (0) the call gets the close signal alone.
async function withDeadline(timeoutMs, closeSignal, call) {
    if (!(timeoutMs > 0)) return call(closeSignal || undefined);
    const { controller, release } = followClose(closeSignal);
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeoutMs);
    try {
        return await call(controller.signal);
    } catch (err) {
        if (timedOut) throw timeoutError(timeoutMs, err);
        throw err;
    } finally {
        clearTimeout(timer);
        release();
    }
}

// A paged listing: the SDK's page iterator carries one abort signal for all its pages, so the
// deadline restarts with every page request and aborts the whole listing when one outlives it.
// `open(signal)` returns the page iterator. Call release() once the listing is done.
function pagedListing(timeoutMs, closeSignal, open) {
    const { controller, release } = followClose(closeSignal);
    const pages = open(controller.signal);
    return {
        async next() {
            let timedOut = false;
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          timedOut = true;
                          controller.abort();
                      }, timeoutMs)
                    : null;
            try {
                return await pages.next();
            } catch (err) {
                if (timedOut) throw timeoutError(timeoutMs, err);
                throw err;
            } finally {
                if (timer) clearTimeout(timer);
            }
        },
        release,
    };
}

// Largest range a copy or append moves in one request.
const MAX_RANGE_SIZE = 4 * MIB;

// A share-relative path: trimmed, '\' read as '/', empty segments dropped. Dot segments and names
// Azure Files does not allow fail with INVALID_PATH; this also keeps '?' out of a rename
// destination, where the SDK would read it as the start of a query string (SEC-AZST-03). An empty
// path fails with `missingCode` when one is given; `nullAsEmpty` reads undefined and null as ''.
function normalizePath(value, label, { missingCode, nullAsEmpty = false } = {}) {
    if (nullAsEmpty && (value === undefined || value === null)) value = '';
    if (typeof value !== 'string') {
        throw createError(`${label} must resolve to a string`, 'INVALID_PATH');
    }
    const normalized = value
        .trim()
        .replace(/\\/g, '/')
        .split('/')
        .filter((part) => part !== '')
        .join('/');
    if (!normalized && missingCode) throw createError(`${label} is missing`, missingCode);
    if (normalized.split('/').some((segment) => segment === '.' || segment === '..')) {
        throw createError(`${label} cannot contain . or .. segments`, 'INVALID_PATH');
    }
    assertValidNames(normalized, label);
    return normalized;
}

function splitFilePath(filePath) {
    const segments = filePath.split('/');
    return {
        directoryPath: segments.slice(0, -1).join('/'),
        fileName: segments[segments.length - 1],
    };
}

function getDirectoryClient(shareClient, directoryPath) {
    let client = shareClient.rootDirectoryClient;
    if (!directoryPath) return client;
    for (const segment of directoryPath.split('/')) client = client.getDirectoryClient(segment);
    return client;
}

function getFileClient(shareClient, filePath) {
    const { directoryPath, fileName } = splitFilePath(filePath);
    return getDirectoryClient(shareClient, directoryPath).getFileClient(fileName);
}

// A storage action's progress after close: the action stops at the next boundary between
// independent steps. Once storage has changed, or may have changed (`changed`: a confirmed change,
// or a mutating call that failed with unknown effects), whatever ends the action after close is
// reported: the stop (NODE_CLOSING) or the storage call's own error. Before that, it completes
// quietly.
function createProgress(label, isClosing) {
    const progress = {
        changed: false,
        boundary() {
            if (isClosing()) {
                throw createError(
                    `${label} stopped on close before it completed; changes already made were kept`,
                    'NODE_CLOSING',
                );
            }
        },
        // Runs one mutating SDK call. A call that fails may still have changed storage, so its
        // failure counts as a change.
        async mutate(call) {
            try {
                return await call();
            } catch (err) {
                progress.changed = true;
                throw err;
            }
        },
    };
    return progress;
}

// Creates each missing level of directoryPath. After close it stops between levels; `changed`
// records a level it actually created.
async function ensureDirectory(shareClient, directoryPath, progress, request) {
    let client = shareClient.rootDirectoryClient;
    if (!directoryPath) return client;
    const segments = directoryPath.split('/');
    for (let index = 0; index < segments.length; index += 1) {
        if (index > 0) progress.boundary();
        client = client.getDirectoryClient(segments[index]);
        const level = client;
        const response = await progress.mutate(() =>
            request((signal) => level.createIfNotExists({ abortSignal: signal })),
        );
        if (response.succeeded) progress.changed = true;
    }
    return client;
}

// A listing page's items as the SDK's own item listing gives them: files, then directories.
function pageItems(page) {
    return [
        ...page.segment.fileItems.map((item) => ({ kind: 'file', ...item })),
        ...page.segment.directoryItems.map((item) => ({ kind: 'directory', ...item })),
    ];
}

// Lists a directory for a multi-step action page by page. After close it stops before the next
// item and before requesting another page; a page without a continuation token ends the listing.
// Each page request runs with the request deadline (SEC-AZST-08); close does not abort it.
async function* listForAction(directoryClient, progress, timeoutMs) {
    const pages = pagedListing(timeoutMs, null, (abortSignal) =>
        directoryClient.listFilesAndDirectories({ abortSignal }).byPage(),
    );
    try {
        for (;;) {
            const { value: page } = await pages.next();
            for (const item of pageItems(page)) {
                progress.boundary();
                yield item;
            }
            if (!page.continuationToken) return;
            progress.boundary();
        }
    } finally {
        pages.release();
    }
}

function fileHttpHeadersFromProperties(properties) {
    const headers = {};
    const mapping = {
        fileContentType: properties.contentType || properties.fileContentType,
        fileContentEncoding: properties.contentEncoding || properties.fileContentEncoding,
        fileContentLanguage: properties.contentLanguage || properties.fileContentLanguage,
        fileCacheControl: properties.cacheControl || properties.fileCacheControl,
        fileContentDisposition: properties.contentDisposition || properties.fileContentDisposition,
    };
    for (const [key, value] of Object.entries(mapping)) {
        if (value !== undefined && value !== null && value !== '') headers[key] = value;
    }
    return headers;
}

// Once the destination file is created, close does not stop its range copies part-way (other
// failures still can). Every call runs with the request deadline (SEC-AZST-08).
async function copyFile(sourceFileClient, destinationFileClient, progress, request) {
    const properties = await request((signal) =>
        sourceFileClient.getProperties({ abortSignal: signal }),
    );
    progress.boundary();
    const size = Number(properties.contentLength || 0);
    const createOptions = {};
    const headers = fileHttpHeadersFromProperties(properties);

    if (Object.keys(headers).length > 0) createOptions.fileHttpHeaders = headers;
    if (properties.metadata) createOptions.metadata = properties.metadata;

    await progress.mutate(() =>
        request((signal) =>
            destinationFileClient.create(size, { ...createOptions, abortSignal: signal }),
        ),
    );
    progress.changed = true;

    for (let offset = 0; offset < size; offset += MAX_RANGE_SIZE) {
        const count = Math.min(MAX_RANGE_SIZE, size - offset);
        const buffer = await request((signal) =>
            sourceFileClient.downloadToBuffer(offset, count, { abortSignal: signal }),
        );
        await request((signal) =>
            destinationFileClient.uploadRange(buffer, offset, count, { abortSignal: signal }),
        );
    }
}

module.exports = {
    MAX_RANGE_SIZE,
    DEFAULTS,
    pickStats,
    assertValidNames,
    validateShareName,
    normalizeBaseDirectory,
    assertInsideBase,
    parseLimit,
    maxFileSizeBytes,
    requestTimeoutMs,
    withDeadline,
    pagedListing,
    createError,
    normalizePath,
    splitFilePath,
    getDirectoryClient,
    getFileClient,
    createProgress,
    ensureDirectory,
    pageItems,
    listForAction,
    copyFile,
};
