'use strict';

// Shared input and request hardening for the Azure Files storage nodes (SEC-AZST-*). Pure
// helpers: no SDK, filesystem, process or network access, and no require.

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

module.exports = {
    MIB,
    DEFAULTS,
    STAT_FIELDS,
    pickStats,
    hasInvalidNameCharacter,
    assertValidNames,
    validateShareName,
    normalizeBaseDirectory,
    assertInsideBase,
    parseLimit,
    maxFileSizeBytes,
    requestTimeoutMs,
    withDeadline,
    pagedListing,
};
