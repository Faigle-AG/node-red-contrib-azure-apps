// The types each typed field offers in the editor. A configured type outside these
// fails clearly before anything is evaluated or requested.
const TYPES = {
    endpoint: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    modelId: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    documentData: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    output: ['msg', 'flow', 'global'],
};

// Defaults of the request and polling bounds (SEC-AZAI-02); 0 in the editor means no limit.
const LIMITS = { timeoutMs: 120000, analysisTimeoutMs: 600000, maxPolls: 600 };

module.exports = function (RED) {
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const { targetValue, validateTarget, writeTarget } = require('./lib/output')(RED);
    const safety = require('./lib/http-safety');

    // Poll pacing: the service's Retry-After when it sends one, else 2 s, kept within 1-60 s.
    const DEFAULT_POLL_MS = 2000;
    const MIN_POLL_MS = 1000;
    const MAX_POLL_MS = 60000;
    // Only these statuses mean "still working"; every other status ends the analysis.
    const RUNNING_STATUSES = new Set(['notStarted', 'running']);

    function pollDelay(response) {
        const suggested = safety.retryAfterMs(response);
        if (suggested === undefined) return DEFAULT_POLL_MS;
        return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, suggested));
    }

    // Document Intelligence requires https, like the Search and Foundry nodes (SEC-AZAI-08).
    function normalizeEndpoint(value) {
        let endpoint;
        try {
            endpoint = new URL(String(value).trim());
        } catch {
            throw safety.createError(
                'Document Intelligence endpoint must be a valid HTTPS URL',
                'INVALID_ENDPOINT',
            );
        }
        if (endpoint.protocol !== 'https:') {
            throw safety.createError(
                'Document Intelligence endpoint must use HTTPS',
                'INVALID_ENDPOINT',
            );
        }
        safety.rejectUserInfo(endpoint, 'Document Intelligence endpoint');
        endpoint.search = '';
        endpoint.hash = '';
        return endpoint;
    }

    // Resolves after ms, or rejects as soon as the signal aborts (on close).
    function wait(ms, signal) {
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                clearTimeout(timer);
                reject(signal.reason);
            };
            const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    function AzureDocumentIntelligenceNode(config) {
        RED.nodes.createNode(this, config);
        this.name = config.name;
        this.configNode = RED.nodes.getNode(config.config);
        this.endpoint = config.endpoint;
        this.endpointType = config.endpointType || 'str';
        this.dynamic = config.dynamic;
        this.modelId = config.modelId;
        this.modelIdType = config.modelIdType || 'str';
        this.documentData = config.documentData;
        this.documentDataType = config.documentDataType || 'msg';
        this.inputType = config.inputType || 'auto';
        this.outputContentFormat = config.outputContentFormat || 'text';
        this.pages = config.pages;
        this.locale = config.locale;
        this.stringIndexType = config.stringIndexType || 'utf16CodeUnit';
        this.features = config.features;
        this.queryFields = config.queryFields;
        this.outputOptions = config.outputOptions;
        this.output = targetValue(config.output);
        this.outputType = config.outputType || 'msg';
        this.timeoutMs = config.timeoutMs;
        this.analysisTimeoutMs = config.analysisTimeoutMs;
        this.maxPolls = config.maxPolls;
        this.maxResponseSize = config.maxResponseSize;
        this.allowedHosts = config.allowedHosts || '';
        this.allowedHostsOnly = config.allowedHostsOnly === true;

        var node = this;
        extendNode(node);

        // Close aborts every request and poll wait in flight, so no further poll is sent; input
        // still in progress then completes without status, output or error.
        const pending = new Set();
        let closing = false;
        node.on('close', function () {
            closing = true;
            for (const controller of pending) {
                try {
                    controller.abort();
                } catch (err) {
                    node.warn(`Could not abort a Document Intelligence request: ${err.message}`);
                }
            }
            node.status.clear();
        });

        node.on('input', async function (msg, send, done) {
            const controller = new AbortController();
            pending.add(controller);
            // The overall analysis deadline and the deadline of the request in flight.
            let analysis = null;
            let request = null;
            const finishClosed = () => {
                if (done) done();
            };
            try {
                if (!node.configNode) throw new Error('Missing Azure configuration');

                // Unsupported types fail before anything is evaluated or requested. Dynamic mode
                // takes the model and document from msg.document, so their types are not checked
                // there.
                for (const [field, label] of [
                    ['endpoint', 'Endpoint'],
                    ['modelId', 'Model'],
                    ['documentData', 'Document data'],
                ]) {
                    const type = node[`${field}Type`];
                    if ((field === 'endpoint' || !node.dynamic) && !TYPES[field].includes(type)) {
                        const err = new Error(`${label} type '${type}' is not supported`);
                        err.code = 'INVALID_CONFIGURATION';
                        throw err;
                    }
                }
                validateTarget(node.output, node.outputType);

                let endpointRaw = await node.getTypedProperty(
                    node.endpoint,
                    node.endpointType,
                    msg,
                );

                if (typeof endpointRaw === 'string') endpointRaw = endpointRaw.trim();
                if (!endpointRaw) throw new Error('Endpoint URL is missing');

                let modelRaw = node.dynamic
                    ? msg.document && msg.document.modelId
                    : await node.getTypedProperty(node.modelId, node.modelIdType, msg);
                if (typeof modelRaw === 'string') modelRaw = modelRaw.trim();
                const docRaw = node.dynamic
                    ? msg.document && msg.document.data
                    : await node.getTypedProperty(node.documentData, node.documentDataType, msg);
                const currentInputType = node.dynamic
                    ? (msg.document && msg.document.inputType) || node.inputType
                    : node.inputType;

                const currentOutputFormat = node.dynamic
                    ? (msg.document && msg.document.outputContentFormat) || node.outputContentFormat
                    : node.outputContentFormat;
                const currentPages = node.dynamic
                    ? (msg.document && msg.document.pages) || node.pages
                    : node.pages;
                const currentLocale = node.dynamic
                    ? (msg.document && msg.document.locale) || node.locale
                    : node.locale;
                const currentStringIndexType = node.dynamic
                    ? (msg.document && msg.document.stringIndexType) || node.stringIndexType
                    : node.stringIndexType;
                const currentFeatures = node.dynamic
                    ? (msg.document && msg.document.features) || node.features
                    : node.features;
                const currentQueryFields = node.dynamic
                    ? (msg.document && msg.document.queryFields) || node.queryFields
                    : node.queryFields;
                const currentOutputOptions = node.dynamic
                    ? (msg.document && (msg.document.outputOptions || msg.document.output)) ||
                      node.outputOptions
                    : node.outputOptions;

                // The node may have closed while the endpoint, model and document were read.
                if (closing) return finishClosed();

                if (!this.endpoint) throw new Error('Endpoint URL is missing');
                if (!modelRaw) throw new Error('Model ID is missing');
                if (!docRaw) throw new Error('Document Data is missing');

                // Endpoint checks come before the token request: https only, and an endpoint from
                // runtime data must name an allowed host (SEC-AZAI-01, SEC-AZAI-08).
                const endpointUrl = normalizeEndpoint(endpointRaw);
                safety.checkEndpointHost(endpointUrl, node.endpointType, {
                    service: 'documentIntelligence',
                    allowedHosts: node.allowedHosts,
                    allowedHostsOnly: node.allowedHostsOnly,
                });
                const requestTimeoutMs = safety.toLimit(
                    node.timeoutMs,
                    'Request timeout',
                    LIMITS.timeoutMs,
                    1000,
                );
                const analysisTimeoutMs = safety.toLimit(
                    node.analysisTimeoutMs,
                    'Analysis timeout',
                    LIMITS.analysisTimeoutMs,
                    1000,
                );
                const maxPolls = safety.toLimit(node.maxPolls, 'Max polls', LIMITS.maxPolls, 1);
                const maxBytes = safety.toMaxBytes(node.maxResponseSize, 'Max response size', 100);

                node.status.processing('authenticating...');

                const authHeaders =
                    node.configNode.authType === 'apiKey'
                        ? { 'Ocp-Apim-Subscription-Key': node.configNode.getApiKey() }
                        : {
                              Authorization: `Bearer ${await node.configNode.getToken('https://cognitiveservices.azure.com/.default')}`,
                          };
                if (closing) return finishClosed();

                node.status.processing('submitting document...');

                let body, contentType;
                if (
                    currentInputType === 'url' ||
                    (currentInputType === 'auto' &&
                        typeof docRaw === 'string' &&
                        docRaw.startsWith('http'))
                ) {
                    body = JSON.stringify({ urlSource: docRaw });
                    contentType = 'application/json';
                } else if (
                    currentInputType === 'base64' ||
                    (currentInputType === 'auto' && typeof docRaw === 'string')
                ) {
                    const cleanBase64 = docRaw.replace(/^data:.*?;base64,/, '');
                    body = Buffer.from(cleanBase64, 'base64');
                    contentType = 'application/octet-stream';
                } else if (
                    currentInputType === 'buffer' ||
                    (currentInputType === 'auto' && Buffer.isBuffer(docRaw))
                ) {
                    body = docRaw;
                    contentType = 'application/octet-stream';
                } else {
                    throw new Error('Invalid or unrecognized document input format');
                }

                const baseUrl = endpointUrl
                    .toString()
                    .replace(/\/+$/, '')
                    .replace(/\/(formrecognizer|documentintelligence)$/i, '');

                const targetUrl = new URL(
                    `${baseUrl}/documentintelligence/documentModels/${encodeURIComponent(modelRaw)}:analyze`,
                );

                targetUrl.searchParams.set('api-version', '2024-11-30');

                if (currentOutputFormat && currentOutputFormat !== 'text') {
                    targetUrl.searchParams.set('outputContentFormat', currentOutputFormat.trim());
                }
                if (
                    currentPages &&
                    typeof currentPages === 'string' &&
                    currentPages.trim() !== ''
                ) {
                    targetUrl.searchParams.set('pages', currentPages.trim());
                }
                if (
                    currentLocale &&
                    typeof currentLocale === 'string' &&
                    currentLocale.trim() !== ''
                ) {
                    targetUrl.searchParams.set('locale', currentLocale.trim());
                }
                if (
                    currentStringIndexType &&
                    typeof currentStringIndexType === 'string' &&
                    currentStringIndexType.trim() !== ''
                ) {
                    targetUrl.searchParams.set('stringIndexType', currentStringIndexType.trim());
                }
                if (currentFeatures) {
                    const featStr = Array.isArray(currentFeatures)
                        ? currentFeatures.join(',')
                        : String(currentFeatures);
                    if (featStr.trim() !== '')
                        targetUrl.searchParams.set('features', featStr.trim());
                }
                if (currentQueryFields) {
                    const qfStr = Array.isArray(currentQueryFields)
                        ? currentQueryFields.join(',')
                        : String(currentQueryFields);
                    if (qfStr.trim() !== '')
                        targetUrl.searchParams.set('queryFields', qfStr.trim());
                }
                if (currentOutputOptions) {
                    const outStr = Array.isArray(currentOutputOptions)
                        ? currentOutputOptions.join(',')
                        : String(currentOutputOptions);
                    if (outStr.trim() !== '') targetUrl.searchParams.set('output', outStr.trim());
                }

                // The analysis deadline covers the submit, every poll and every wait; each
                // request also has its own deadline, armed until its body has been read.
                analysis = safety.deadline(
                    controller.signal,
                    analysisTimeoutMs,
                    'Document analysis',
                );
                const readOptions = (signal) => ({
                    maxBytes,
                    signal,
                    label: 'Document Intelligence response',
                });

                request = safety.deadline(analysis.signal, requestTimeoutMs);
                const initialResponse = await fetch(targetUrl.toString(), {
                    method: 'POST',
                    headers: {
                        ...authHeaders,
                        'Content-Type': contentType,
                    },
                    body: body,
                    signal: request.signal,
                    redirect: 'error',
                });

                if (!initialResponse.ok) {
                    const errData = await safety.readBody(
                        initialResponse,
                        readOptions(request.signal),
                    );
                    throw new Error(`Analyze API error ${initialResponse.status}: ${errData}`);
                }
                request.clear();
                request = null;
                if (closing) return finishClosed();

                // The poll URL comes from the response; credentials go only to the endpoint's
                // own origin over https (SEC-AZAI-05).
                const operationHeader = initialResponse.headers.get('Operation-Location');
                if (!operationHeader) {
                    throw new Error('Did not receive Operation-Location header from Azure');
                }
                const operationLocation = safety.requireOrigin(
                    operationHeader,
                    endpointUrl.origin,
                    'Operation-Location',
                    'INVALID_OPERATION_LOCATION',
                );

                node.status.processing('analyzing...');

                let resultData = null;
                let delay = pollDelay(initialResponse);
                let polls = 0;

                for (;;) {
                    await wait(delay, analysis.signal);
                    // Close normally ends the wait early; if its abort failed, stop here instead.
                    if (closing) return finishClosed();

                    polls += 1;
                    request = safety.deadline(analysis.signal, requestTimeoutMs);
                    const pollResponse = await fetch(operationLocation, {
                        method: 'GET',
                        headers: authHeaders,
                        signal: request.signal,
                        redirect: 'error',
                    });

                    if (!pollResponse.ok) {
                        const errData = await safety.readBody(
                            pollResponse,
                            readOptions(request.signal),
                        );
                        throw new Error(`Polling API error ${pollResponse.status}: ${errData}`);
                    }

                    resultData = await safety.readBody(pollResponse, {
                        ...readOptions(request.signal),
                        json: true,
                    });
                    request.clear();
                    request = null;
                    if (closing) return finishClosed();

                    const status = resultData && resultData.status;
                    if (status === 'succeeded') break;
                    if (status === 'failed') {
                        throw safety.createError(
                            `Document analysis failed: ${JSON.stringify(resultData.error)}`,
                            'ANALYSIS_FAILED',
                        );
                    }
                    if (!RUNNING_STATUSES.has(status)) {
                        // canceled, a missing or an unknown status: never poll on (SEC-AZAI-02).
                        throw safety.createError(
                            `Document analysis ended with status '${String(status).slice(0, 64)}'`,
                            'ANALYSIS_NOT_COMPLETED',
                        );
                    }
                    if (maxPolls && polls >= maxPolls) {
                        throw safety.createError(
                            `Document analysis did not complete within ${maxPolls} polls`,
                            'POLL_LIMIT_EXCEEDED',
                        );
                    }
                    delay = pollDelay(pollResponse);
                }
                analysis.clear();

                var docDetails = {
                    action: 'analyze',
                    status: 'succeeded',
                    modelId: modelRaw,
                    analysis: resultData,
                };

                await writeTarget(node, node.output, node.outputType, msg, docDetails, {
                    isClosing: () => closing,
                });
                if (closing) return finishClosed();

                node.status.succeeded('analysis complete');
                send(msg);

                if (done) done();
            } catch (caught) {
                const analysisTimedOut = analysis ? analysis.timedOut() : false;
                const requestTimedOut = request ? request.timedOut() : false;
                if (closing) return finishClosed();
                let err = safety.normalizeFetchError(caught);
                if (analysisTimedOut) {
                    err = safety.createError(
                        'Document analysis did not complete within the analysis timeout',
                        'ANALYSIS_TIMEOUT',
                        { cause: caught },
                    );
                } else if (requestTimedOut) {
                    err = safety.createError(
                        'Document Intelligence request timed out',
                        'REQUEST_TIMEOUT',
                        { cause: caught },
                    );
                }
                node.status.failed(err.code || err.message || 'Azure API error');
                if (done) done(err);
                else node.error(err, msg);
            } finally {
                if (request) request.clear();
                if (analysis) analysis.clear();
                pending.delete(controller);
            }
        });
    }

    RED.nodes.registerType('azure-document-intelligence', AzureDocumentIntelligenceNode);
};

module.exports.TYPES = TYPES;
module.exports.LIMITS = LIMITS;
