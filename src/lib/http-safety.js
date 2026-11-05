'use strict';

// Shared request hardening for the AI Search, Document Intelligence, Foundry and Graph email
// nodes. This module never calls fetch itself: each node passes its own fetch, so tests that bind
// fetch into a node module keep control of every request.

const MIB = 1024 * 1024;

// Official endpoint domain suffixes per service, for global Azure, Azure Government and Azure
// operated by 21Vianet. Sources: "Compare Azure Government and global Azure" (endpoint table),
// the docs.azure.cn AI Search and AI services pages, and "Speech service in sovereign clouds"
// (regional api.cognitive.* endpoints). Hosts that are not listed here (custom
// domains, other sovereign hosts) can be added per node in "Additional allowed hosts".
const SERVICE_HOST_SUFFIXES = {
    search: ['search.windows.net', 'search.azure.us', 'search.azure.cn'],
    // Custom subdomains, plus the shared regional endpoints (<region>.api.cognitive.…).
    documentIntelligence: [
        'cognitiveservices.azure.com',
        'cognitiveservices.azure.us',
        'cognitiveservices.azure.cn',
        'services.ai.azure.com',
        'api.cognitive.microsoft.com',
        'api.cognitive.microsoft.us',
        'api.cognitive.azure.cn',
    ],
    foundry: [
        'openai.azure.com',
        'openai.azure.us',
        'services.ai.azure.com',
        'cognitiveservices.azure.com',
        'cognitiveservices.azure.us',
        'cognitiveservices.azure.cn',
    ],
};

// Endpoint sources whose value can come from runtime data. `str` and `env` are written by the
// flow author or the operator and stay unrestricted.
const RUNTIME_SOURCES = new Set(['msg', 'flow', 'global', 'jsonata']);

const GRAPH_ORIGIN = 'https://graph.microsoft.com';

function createError(message, code, extra) {
    const err = new Error(message);
    if (code) err.code = code;
    if (extra) Object.assign(err, extra);
    return err;
}

function isRuntimeSource(type) {
    return RUNTIME_SOURCES.has(type);
}

const HOST_ENTRY = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

// Parses the "Additional allowed hosts" text: entries separated by commas, semicolons or
// whitespace. `*.example.com` allows every subdomain of example.com; any other entry is an exact
// host name.
function parseHostList(text) {
    if (text === undefined || text === null) return [];
    const entries = [];
    for (const raw of String(text).split(/[\s,;]+/)) {
        const entry = raw.trim().toLowerCase().replace(/\.$/, '');
        if (!entry) continue;
        if (!HOST_ENTRY.test(entry)) {
            throw createError(
                `Additional allowed hosts contains an invalid entry '${entry.slice(0, 80)}'`,
                'INVALID_CONFIGURATION',
            );
        }
        entries.push(
            entry.startsWith('*.')
                ? { suffix: true, host: entry.slice(2) }
                : { suffix: false, host: entry },
        );
    }
    return entries;
}

function hostMatches(hostname, entry) {
    if (entry.suffix) return hostname.endsWith(`.${entry.host}`);
    return hostname === entry.host;
}

// Throws ENDPOINT_NOT_ALLOWED unless an endpoint that came from runtime data names an allowed
// host. Called before any token is requested or request is sent.
function checkEndpointHost(url, sourceType, options) {
    if (!isRuntimeSource(sourceType)) return;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    const entries = parseHostList(options.allowedHosts);
    if (!options.allowedHostsOnly) {
        for (const suffix of SERVICE_HOST_SUFFIXES[options.service]) {
            entries.push({ suffix: true, host: suffix });
        }
    }
    if (entries.some((entry) => hostMatches(hostname, entry))) return;
    throw createError(
        `Endpoint host '${hostname}' from ${sourceType} is not allowed; ` +
            'add it to Additional allowed hosts or configure a static endpoint',
        'ENDPOINT_NOT_ALLOWED',
    );
}

// Rejects user:password@ in an endpoint without echoing it.
function rejectUserInfo(url, label) {
    if (url.username || url.password) {
        throw createError(`${label} must not contain user credentials`, 'INVALID_ENDPOINT');
    }
}

// The base URL of an Azure AI Search service: https, without user info, path, query or hash.
function searchEndpoint(value) {
    if (typeof value !== 'string' || !value.trim()) {
        throw new Error('Azure AI Search endpoint is missing');
    }

    let endpoint;
    try {
        endpoint = new URL(value.trim());
    } catch {
        throw new Error('Azure AI Search endpoint must be a valid HTTPS URL');
    }

    if (endpoint.protocol !== 'https:') {
        throw new Error('Azure AI Search endpoint must use HTTPS');
    }
    rejectUserInfo(endpoint, 'Azure AI Search endpoint');

    endpoint.search = '';
    endpoint.hash = '';
    endpoint.pathname = '/';
    return endpoint.toString().replace(/\/+$/, '');
}

// The error for a failed AI Search response: the service's message or code, else
// "<what> failed with HTTP <status>".
function searchHttpError(response, body, name, what) {
    const serviceError = body && body.error;
    const message =
        (serviceError && (serviceError.message || serviceError.code)) ||
        (body && body.message) ||
        `${what} failed with HTTP ${response.status}`;

    const err = new Error(message);
    err.name = name;
    err.statusCode = response.status;
    err.code = serviceError && serviceError.code;
    err.details = body;
    err.requestId = response.headers.get('x-ms-request-id');
    return err;
}

// Azure AI Search index and alias names: lowercase letters, digits and dashes, starting with a
// letter or digit, at most 128 characters. Anything else (dots, slashes, quotes, `?`, `#`) is
// rejected before a request is built, so a name can never leave its URL segment.
const INDEX_NAME = /^[a-z0-9][a-z0-9-]{0,127}$/;

function toIndexName(value) {
    const name = String(value === undefined || value === null ? '' : value).trim();
    if (!INDEX_NAME.test(name)) {
        throw createError(
            'Index name must be 1-128 lowercase letters, digits or dashes and start with a letter or digit',
            'INVALID_INDEX_NAME',
        );
    }
    return name;
}

// Rejects a URL path id that is a dot segment: encodeURIComponent keeps '.' and '..', and URL
// parsing would then remove or climb the segment.
function rejectDotSegment(id, label, code) {
    if (id === '.' || id === '..') {
        throw createError(`${label} must not be '.' or '..'`, code);
    }
    return id;
}

// Converts a configured size in MiB (0 = no limit) into bytes.
function toMaxBytes(value, label, fallbackMiB) {
    if (value === undefined || value === null || value === '') value = fallbackMiB;
    const number = Number(value);
    if (typeof value === 'boolean' || !Number.isFinite(number) || number < 0) {
        throw createError(
            `${label} must be a number of MiB of at least 0 (0 = no limit)`,
            'INVALID_CONFIGURATION',
        );
    }
    return Math.floor(number * MIB);
}

// Validates a configured duration or count: an integer of at least `min`, or 0 for no limit.
function toLimit(value, label, fallback, min = 1) {
    if (value === undefined || value === null || value === '') value = fallback;
    const number = Number(value);
    if (
        typeof value === 'boolean' ||
        !Number.isSafeInteger(number) ||
        (number !== 0 && number < min)
    ) {
        throw createError(
            `${label} must be 0 (no limit) or an integer of at least ${min}`,
            'INVALID_CONFIGURATION',
        );
    }
    return number;
}

function timeoutError(ms, label) {
    return createError(`${label || 'Request'} timed out after ${ms} ms`, 'REQUEST_TIMEOUT');
}

// A signal that aborts on close (`parent`) or after `ms` (0 = no deadline). The deadline stays
// armed until clear() is called, so callers keep it until the response body has been read.
function deadline(parent, ms, label) {
    const signals = parent ? [parent] : [];
    if (!ms) {
        return {
            signal: signals.length ? signals[0] : new AbortController().signal,
            timedOut: () => false,
            clear() {},
        };
    }
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(timeoutError(ms, label)), ms);
    signals.push(timer.signal);
    return {
        signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
        timedOut: () => timer.signal.aborted,
        clear: () => clearTimeout(handle),
    };
}

// Settles like `promise`, or rejects with the signal's reason as soon as it aborts. A late
// rejection of the abandoned promise is absorbed.
function untilAborted(promise, signal) {
    promise.catch(() => {});
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

function tooLargeError(maxBytes, label) {
    return createError(
        `${label || 'Response'} exceeds the configured limit of ${maxBytes} bytes`,
        'RESPONSE_TOO_LARGE',
    );
}

function declaredLength(response) {
    const headers = response && response.headers;
    if (!headers || typeof headers.get !== 'function') return undefined;
    const value = headers.get('content-length');
    if (value === null || value === undefined || value === '') return undefined;
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
}

function cancelBody(response) {
    try {
        if (response.body && typeof response.body.cancel === 'function') {
            response.body.cancel().catch(() => {});
        }
    } catch {
        // The body is already locked or gone; nothing to release.
    }
}

// Reads a response body as text with a size cap (0 = no limit), bounded by `signal`. The declared
// Content-Length is checked first, and the cap is enforced again while streaming, because a
// declared length can be missing or wrong. Stand-ins without a body stream (test doubles) are
// read through their own text()/json(), still bounded by the signal.
async function readBody(response, { maxBytes = 0, signal, json = false, label } = {}) {
    const declared = declaredLength(response);
    if (maxBytes && declared !== undefined && declared > maxBytes) {
        cancelBody(response);
        throw tooLargeError(maxBytes, label);
    }

    const body = response.body;
    if (body && typeof body.getReader === 'function') {
        const reader = body.getReader();
        const chunks = [];
        let total = 0;
        for (;;) {
            const { done, value } = await untilAborted(reader.read(), signal);
            if (done) break;
            total += value.byteLength;
            if (maxBytes && total > maxBytes) {
                reader.cancel().catch(() => {});
                throw tooLargeError(maxBytes, label);
            }
            chunks.push(value);
        }
        const text = Buffer.concat(chunks).toString('utf8');
        return json ? JSON.parse(text) : text;
    }

    if (json && typeof response.json === 'function') {
        return untilAborted(
            Promise.resolve().then(() => response.json()),
            signal,
        );
    }
    const text = await untilAborted(
        Promise.resolve().then(() => response.text()),
        signal,
    );
    if (maxBytes && typeof text === 'string' && Buffer.byteLength(text) > maxBytes) {
        throw tooLargeError(maxBytes, label);
    }
    return json ? JSON.parse(text) : text;
}

// A fetch error caused by `redirect: 'error'` gets a clear code; other errors pass unchanged.
function normalizeFetchError(err) {
    const cause = err && err.cause;
    if (
        err &&
        err.name === 'TypeError' &&
        cause &&
        /redirect/i.test(String(cause.message || cause))
    ) {
        return createError(
            'The service answered with a redirect; credentialed requests do not follow redirects',
            'REDIRECT_NOT_ALLOWED',
            { cause: err },
        );
    }
    return err;
}

// Resolves a URL taken from a remote response (Operation-Location, @odata.nextLink) and requires
// https and the given origin, so credentials never leave the configured service.
function requireOrigin(value, origin, label, code) {
    let url;
    try {
        url = new URL(String(value), origin);
    } catch {
        throw createError(`${label} is not a valid URL`, code);
    }
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) {
        throw createError(`${label} must use https on ${origin}; refusing to follow it`, code);
    }
    return url.toString();
}

// Parses a Retry-After header (seconds or an HTTP date) into milliseconds, or undefined.
function retryAfterMs(response, now = Date.now()) {
    const headers = response && response.headers;
    if (!headers || typeof headers.get !== 'function') return undefined;
    const value = headers.get('retry-after');
    if (value === null || value === undefined || String(value).trim() === '') return undefined;
    const text = String(value).trim();
    if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
    const date = Date.parse(text);
    return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

// Wraps a fetch for an SDK (Foundry): no redirects, a deadline that stays armed while the body is
// read, and a size-capped body. Errors surface while the SDK reads the body, not as connection
// failures, so the SDK does not retry them.
function boundedFetch(fetchImpl, { timeoutMs = 0, maxBytes = 0, label } = {}) {
    return async function (url, init = {}) {
        const limit = deadline(init.signal, timeoutMs, label);
        let response;
        try {
            response = await fetchImpl(url, { ...init, redirect: 'error', signal: limit.signal });
        } catch (err) {
            limit.clear();
            throw normalizeFetchError(err);
        }
        if (!response || !response.body || typeof response.body.getReader !== 'function') {
            limit.clear();
            return response;
        }

        const declared = declaredLength(response);
        const reader = response.body.getReader();
        let total = 0;
        const fail = (controller, err) => {
            limit.clear();
            reader.cancel().catch(() => {});
            controller.error(err);
        };
        const stream = new ReadableStream({
            start(controller) {
                if (maxBytes && declared !== undefined && declared > maxBytes) {
                    fail(controller, tooLargeError(maxBytes, label));
                }
            },
            async pull(controller) {
                try {
                    const { done, value } = await untilAborted(reader.read(), limit.signal);
                    if (done) {
                        limit.clear();
                        controller.close();
                        return;
                    }
                    total += value.byteLength;
                    if (maxBytes && total > maxBytes) {
                        fail(controller, tooLargeError(maxBytes, label));
                        return;
                    }
                    controller.enqueue(value);
                } catch (err) {
                    fail(controller, err);
                }
            },
            cancel(reason) {
                limit.clear();
                return reader.cancel(reason).catch(() => {});
            },
        });
        const wrapped = new Response(stream, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });
        Object.defineProperty(wrapped, 'url', { value: response.url });
        return wrapped;
    };
}

// Parses the optional mailbox allowlist of an Azure Email Config: entries separated by commas,
// semicolons or whitespace, compared case-insensitively. `*@contoso.com` allows every mailbox of
// that domain; any other entry is an exact UserPrincipalName, address or object ID.
function parseMailboxList(text) {
    if (text === undefined || text === null) return [];
    return String(text)
        .split(/[\s,;]+/)
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
}

// Throws MAILBOX_NOT_ALLOWED when the config lists allowed mailboxes and `userId` is not one of
// them (SEC-AZAI-12). An empty list keeps the unrestricted behaviour.
function checkMailbox(configNode, userId) {
    const entries = parseMailboxList(configNode && configNode.allowedMailboxes);
    if (!entries.length) return;
    const id = String(userId).trim().toLowerCase();
    const allowed = entries.some((entry) =>
        entry.startsWith('*@')
            ? id.endsWith(entry.slice(1)) && id.length > entry.length - 1
            : entry === id,
    );
    if (!allowed) {
        throw createError(
            'Mailbox is not in the Allowed mailboxes of the Azure Email Config',
            'MAILBOX_NOT_ALLOWED',
        );
    }
}

// The static mailbox of a deployed email configuration for the editor's folder routes, or the
// message the route answers with 400.
function folderMailbox(configNode) {
    if (!configNode) return { error: 'A deployed Azure Email Config is required' };
    if ((configNode.userIdType || 'str') !== 'str') {
        return { error: 'Folder loading requires a static User ID / Email in Azure Email Config' };
    }
    const userId = String(configNode.userId || '').trim();
    if (!userId || userId === '.' || userId === '..') {
        return { error: 'User ID / Email is required in Azure Email Config' };
    }
    try {
        checkMailbox(configNode, userId);
    } catch (err) {
        return { error: err.message };
    }
    return { userId };
}

// Limits of the editor's folder discovery (the /email-*/folders admin routes, SEC-AZAI-07).
const FOLDER_LIMITS = {
    maxRequests: 500,
    maxDepth: 32,
    maxFolders: 10000,
    requestTimeoutMs: 30000,
    totalTimeoutMs: 120000,
    maxBytes: 16 * MIB,
};

function folderBudget(limits = FOLDER_LIMITS) {
    const total = deadline(undefined, limits.totalTimeoutMs, 'Folder loading');
    let requests = 0;
    let folders = 0;
    return {
        limits,
        signal: total.signal,
        timedOut: total.timedOut,
        clear: total.clear,
        request() {
            requests += 1;
            if (requests > limits.maxRequests) {
                throw createError(
                    `Folder loading stopped after ${limits.maxRequests} Graph requests`,
                    'FOLDER_LIMIT_EXCEEDED',
                );
            }
        },
        folder() {
            folders += 1;
            if (folders > limits.maxFolders) {
                throw createError(
                    `Folder loading stopped after ${limits.maxFolders} folders`,
                    'FOLDER_LIMIT_EXCEEDED',
                );
            }
        },
        depth(level) {
            if (level > limits.maxDepth) {
                throw createError(
                    `Folder tree is deeper than ${limits.maxDepth} levels`,
                    'FOLDER_LIMIT_EXCEEDED',
                );
            }
        },
    };
}

// Reads every page of a Graph collection for the folder routes. Each page is a bounded request
// (timeout, size cap, no redirects), and @odata.nextLink is followed only on
// https://graph.microsoft.com, so the token never goes to another host.
async function listGraphCollection(fetchImpl, url, token, budget) {
    const items = [];
    let next = url;
    while (next) {
        budget.request();
        const limit = deadline(budget.signal, budget.limits.requestTimeoutMs, 'Graph request');
        let data;
        try {
            const response = await fetchImpl(next, {
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
                signal: limit.signal,
                redirect: 'error',
            });
            const options = { maxBytes: budget.limits.maxBytes, signal: limit.signal };
            if (!response.ok) {
                const errData = await readBody(response, options);
                throw new Error(`Graph API error ${response.status}: ${errData}`);
            }
            data = await readBody(response, { ...options, json: true });
        } catch (err) {
            if (budget.timedOut()) {
                throw createError('Folder loading timed out', 'REQUEST_TIMEOUT');
            }
            if (limit.timedOut()) throw createError('Graph request timed out', 'REQUEST_TIMEOUT');
            throw normalizeFetchError(err);
        } finally {
            limit.clear();
        }
        if (data && Array.isArray(data.value)) items.push(...data.value);
        const link = data && data['@odata.nextLink'];
        next = link
            ? requireOrigin(link, GRAPH_ORIGIN, '@odata.nextLink', 'INVALID_NEXT_LINK')
            : null;
    }
    return items;
}

// A capped response body as JSON: {} when empty, { message: text } when it is not JSON.
async function readJsonBody(response, options) {
    const text = await readBody(response, options);
    if (!text) return {};

    try {
        return JSON.parse(text);
    } catch {
        return { message: text };
    }
}

module.exports = {
    GRAPH_ORIGIN,
    createError,
    isRuntimeSource,
    checkEndpointHost,
    rejectUserInfo,
    searchEndpoint,
    searchHttpError,
    toIndexName,
    rejectDotSegment,
    toMaxBytes,
    toLimit,
    deadline,
    readBody,
    readJsonBody,
    normalizeFetchError,
    requireOrigin,
    retryAfterMs,
    boundedFetch,
    checkMailbox,
    folderMailbox,
    folderBudget,
    listGraphCollection,
};
