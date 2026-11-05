'use strict';

// The types each typed field offers in the editor (Phase 2.9). A configured type outside these
// fails clearly before anything is evaluated or requested.
const TYPES = {
    endpoint: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    indexName: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    documents: ['msg', 'flow', 'global', 'json', 'jsonata', 'env'],
    output: ['msg', 'flow', 'global'],
};

// The Azure AI Search indexing payload limit per request.
const MAX_BATCH_BYTES = 16 * 1024 * 1024;
const ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ value: [] }), 'utf8');

// Splits the documents into batches of at most batchSize documents and maxBytes of JSON. Each
// document is serialized once to measure it, and a running byte total per batch replaces
// re-serializing every candidate batch (SEC-AZAI-04). The total equals the size of
// JSON.stringify({ value: batch }): the envelope plus the documents plus one comma between
// neighbours.
function buildBatches(documents, batchSize, maxBytes = MAX_BATCH_BYTES) {
    const batches = [];
    let current = [];
    let currentBytes = ENVELOPE_BYTES;

    for (const document of documents) {
        const documentBytes = Buffer.byteLength(JSON.stringify(document), 'utf8');
        if (ENVELOPE_BYTES + documentBytes > maxBytes) {
            throw new Error(
                'A single document exceeds the Azure AI Search 16 MB indexing payload limit',
            );
        }

        const addedBytes = documentBytes + (current.length > 0 ? 1 : 0);
        if (
            current.length > 0 &&
            (current.length >= batchSize || currentBytes + addedBytes > maxBytes)
        ) {
            batches.push(current);
            current = [document];
            currentBytes = ENVELOPE_BYTES + documentBytes;
        } else {
            current.push(document);
            currentBytes += addedBytes;
        }
    }

    if (current.length > 0) batches.push(current);
    return batches;
}

module.exports = function (RED) {
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const safety = require('./lib/http-safety');

    const SEARCH_SCOPE = 'https://search.azure.com/.default';
    const API_VERSION = '2026-04-01';
    const MAX_BATCH_DOCUMENTS = 1000;
    const VALID_ACTIONS = new Set(['upload', 'merge', 'mergeOrUpload', 'delete']);

    function normalizeEndpoint(value) {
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
        safety.rejectUserInfo(endpoint, 'Azure AI Search endpoint');

        endpoint.search = '';
        endpoint.hash = '';
        endpoint.pathname = '/';
        return endpoint.toString().replace(/\/+$/, '');
    }

    function toInteger(value, label, min, max) {
        const number = Number(value);
        if (!Number.isInteger(number) || number < min || (max !== undefined && number > max)) {
            const range = max === undefined ? `at least ${min}` : `between ${min} and ${max}`;
            throw new Error(`${label} must be an integer ${range}`);
        }
        return number;
    }

    function parseJsonValue(value, label) {
        if (Buffer.isBuffer(value)) value = value.toString('utf8');

        if (typeof value === 'string') {
            const trimmed = value.trim();
            if (!trimmed) throw new Error(`${label} is empty`);
            try {
                return JSON.parse(trimmed);
            } catch (err) {
                const wrapped = new Error(`${label} must contain valid JSON`);
                wrapped.cause = err;
                throw wrapped;
            }
        }

        return value;
    }

    function normalizeDocuments(value) {
        value = parseJsonValue(value, 'Documents');

        let documents;
        if (Array.isArray(value)) {
            documents = value;
        } else if (value && typeof value === 'object' && Array.isArray(value.value)) {
            documents = value.value;
        } else if (value && typeof value === 'object') {
            documents = [value];
        } else {
            throw new Error(
                'Documents must resolve to an object, an array, or an object with a value array',
            );
        }

        if (documents.length === 0) throw new Error('Documents array is empty');

        return documents.map((document, index) => {
            if (
                !document ||
                typeof document !== 'object' ||
                Array.isArray(document) ||
                Buffer.isBuffer(document)
            ) {
                throw new Error(`Document ${index + 1} must be a JSON object`);
            }
            return { ...document };
        });
    }

    function applyActions(documents, actionMode) {
        return documents.map((document, index) => {
            const copy = { ...document };

            if (actionMode === 'document') {
                const documentAction = copy['@search.action'];
                if (!VALID_ACTIONS.has(documentAction)) {
                    throw new Error(
                        `Document ${index + 1} must contain a valid @search.action when Action is set to 'From document'`,
                    );
                }
            } else {
                if (!VALID_ACTIONS.has(actionMode)) {
                    throw new Error(`Unsupported indexing action '${actionMode}'`);
                }
                copy['@search.action'] = actionMode;
            }

            return copy;
        });
    }

    async function readResponseBody(response, options) {
        const text = await safety.readBody(response, options);
        if (!text) return {};

        try {
            return JSON.parse(text);
        } catch {
            return { message: text };
        }
    }

    function createHttpError(response, body) {
        const serviceError = body && body.error;
        const message =
            (serviceError && (serviceError.message || serviceError.code)) ||
            (body && body.message) ||
            `Azure AI Search indexing request failed with HTTP ${response.status}`;

        const err = new Error(message);
        err.name = 'AzureAiSearchSyncError';
        err.statusCode = response.status;
        err.code = serviceError && serviceError.code;
        err.details = body;
        err.requestId = response.headers.get('x-ms-request-id');
        return err;
    }

    function createDocumentError(summary) {
        const err = new Error(
            `Azure AI Search rejected ${summary.failed} of ${summary.total} document actions`,
        );
        err.name = 'AzureAiSearchDocumentError';
        err.code = 'DOCUMENT_INDEXING_FAILED';
        err.details = summary;
        return err;
    }

    function createTargetUrl(endpoint, indexName) {
        const encodedIndexName = encodeURIComponent(indexName);
        return `${endpoint}/indexes('${encodedIndexName}')/docs/search.index?api-version=${API_VERSION}`;
    }

    function AzureAiSearchSyncNode(config) {
        RED.nodes.createNode(this, config);

        this.name = config.name;
        this.configNode = RED.nodes.getNode(config.config);
        this.endpoint = config.endpoint;
        this.endpointType = config.endpointType || 'str';
        this.indexName = config.indexName;
        this.indexNameType = config.indexNameType || 'str';
        this.documents = config.documents || 'payload';
        this.documentsType = config.documentsType || 'msg';
        this.action = config.action || 'mergeOrUpload';
        this.batchSize = config.batchSize === '' ? 500 : config.batchSize;
        this.timeoutMs = config.timeoutMs === '' ? 30000 : config.timeoutMs;
        this.maxResponseSize = config.maxResponseSize;
        this.allowedHosts = config.allowedHosts || '';
        this.allowedHostsOnly = config.allowedHostsOnly === true;
        this.failOnDocumentError = config.failOnDocumentError !== false;
        this.output =
            typeof config.output === 'string' && config.output.trim()
                ? config.output.trim()
                : 'payload';
        this.outputType = config.outputType || 'msg';
        this.outputMode = config.outputMode || 'summary';
        this.enableLogging = config.enableLogging === true;

        const node = this;
        extendNode(node);

        // Close aborts every request in flight; input still in progress then completes without
        // status, output or error. Close is reported apart from this node's request timeout.
        const pending = new Set();
        let closing = false;
        node.on('close', function () {
            closing = true;
            for (const controller of pending) {
                try {
                    controller.abort();
                } catch (err) {
                    node.warn(`Could not abort an Azure AI Search request: ${err.message}`);
                }
            }
            node.status.clear();
        });

        node.on('input', async function (msg, send, done) {
            // The controller and deadline of this input's batch in flight, if any.
            let batchController = null;
            let batchDeadline = null;
            const finishClosed = () => {
                if (done) done();
            };
            try {
                if (!node.configNode) throw new Error('Missing Azure configuration');

                // Unsupported types fail before anything is evaluated or requested.
                for (const [field, label] of [
                    ['endpoint', 'Endpoint'],
                    ['indexName', 'Index name'],
                    ['documents', 'Documents'],
                ]) {
                    const type = node[`${field}Type`];
                    if (!TYPES[field].includes(type)) {
                        const err = new Error(`${label} type '${type}' is not supported`);
                        err.code = 'INVALID_CONFIGURATION';
                        throw err;
                    }
                }
                if (!TYPES.output.includes(node.outputType)) {
                    throw new Error(`Unsupported target property type: ${node.outputType}`);
                }

                node.status.processing('preparing documents...');

                const endpointValue = await node.getValidatedProperty(
                    node.endpoint,
                    node.endpointType,
                    msg,
                    'Endpoint',
                    { required: true, trimString: true, code: 'ENDPOINT_MISSING' },
                );
                const indexNameValue = await node.getValidatedProperty(
                    node.indexName,
                    node.indexNameType,
                    msg,
                    'Index name',
                    { required: true, trimString: true, code: 'INDEX_NAME_MISSING' },
                );
                const documentsValue = await node.getTypedProperty(
                    node.documents,
                    node.documentsType,
                    msg,
                );
                // The node may have closed while the values were read.
                if (closing) return finishClosed();

                const endpoint = normalizeEndpoint(endpointValue);
                // An endpoint from runtime data must name an allowed host (SEC-AZAI-01).
                safety.checkEndpointHost(new URL(endpoint), node.endpointType, {
                    service: 'search',
                    allowedHosts: node.allowedHosts,
                    allowedHostsOnly: node.allowedHostsOnly,
                });
                const indexName = safety.toIndexName(indexNameValue);
                const maxBytes = safety.toMaxBytes(node.maxResponseSize, 'Max response size', 16);
                const batchSize = toInteger(node.batchSize, 'Batch size', 1, MAX_BATCH_DOCUMENTS);
                const timeoutMs = toInteger(node.timeoutMs, 'Timeout', 1000);
                const documents = applyActions(normalizeDocuments(documentsValue), node.action);
                const batches = buildBatches(documents, batchSize);

                const headers = {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                };

                if (node.configNode.authType === 'apiKey') {
                    headers['api-key'] = node.configNode.getApiKey();
                } else if (node.configNode.authType === 'entra') {
                    const token = await node.configNode.getToken(SEARCH_SCOPE);
                    if (closing) return finishClosed();
                    headers.Authorization = `Bearer ${token}`;
                } else {
                    throw new Error(
                        `Azure AI Search requires Entra ID or API key authentication, but Azure Config uses '${node.configNode.authType}'`,
                    );
                }

                const targetUrl = createTargetUrl(endpoint, indexName);
                const results = [];
                const responses = [];

                for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
                    const batch = batches[batchIndex];
                    node.status.processing(
                        `indexing batch ${batchIndex + 1}/${batches.length} (${batch.length})...`,
                    );

                    if (node.enableLogging) {
                        node.log(
                            `Indexing ${batch.length} document(s) into Azure AI Search index '${indexName}' ` +
                                `(batch ${batchIndex + 1}/${batches.length}, api-version=${API_VERSION})`,
                        );
                    }

                    const controller = new AbortController();
                    batchController = controller;
                    pending.add(controller);
                    // The deadline stays armed until the response body has been read.
                    batchDeadline = safety.deadline(controller.signal, timeoutMs);

                    const response = await fetch(targetUrl, {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({ value: batch }),
                        signal: batchDeadline.signal,
                        redirect: 'error',
                    });

                    const responseBody = await readResponseBody(response, {
                        maxBytes,
                        signal: batchDeadline.signal,
                        label: 'Azure AI Search response',
                    });
                    batchDeadline.clear();
                    batchDeadline = null;
                    pending.delete(controller);
                    batchController = null;
                    // After close no further batch is sent and no output written.
                    if (closing) return finishClosed();
                    if (!response.ok) throw createHttpError(response, responseBody);

                    const batchResults = Array.isArray(responseBody.value)
                        ? responseBody.value
                        : [];
                    results.push(...batchResults);
                    responses.push({
                        batch: batchIndex + 1,
                        httpStatus: response.status,
                        requestId: response.headers.get('x-ms-request-id'),
                        response: responseBody,
                    });
                }

                const failedResults = results.filter((result) => result && result.status !== true);
                const succeededResults = results.filter(
                    (result) => result && result.status === true,
                );
                const summary = {
                    action: node.action,
                    indexName,
                    apiVersion: API_VERSION,
                    total: documents.length,
                    succeeded: succeededResults.length,
                    failed: failedResults.length,
                    batches: batches.length,
                    results,
                };

                msg.azureSearchSync = summary;

                let outputValue;
                if (node.outputMode === 'results') outputValue = results;
                else if (node.outputMode === 'responses') outputValue = responses;
                else outputValue = summary;

                await node.setTypedProperty(node.output, node.outputType, msg, outputValue);
                if (closing) return finishClosed();

                if (failedResults.length > 0 && node.failOnDocumentError) {
                    throw createDocumentError(summary);
                }

                send(msg);
                if (done) done();

                if (failedResults.length > 0) {
                    node.status.warning(`${failedResults.length} document(s) failed`);
                } else {
                    node.status.succeeded(`${succeededResults.length} document(s) indexed`, {
                        next: () => node.status.waiting('waiting for input'),
                    });
                }
            } catch (caught) {
                const timedOut = batchDeadline ? batchDeadline.timedOut() : false;
                if (batchDeadline) batchDeadline.clear();
                if (closing) return finishClosed();
                const err = safety.normalizeFetchError(caught);
                const isTimeout = timedOut || (err && err.name === 'AbortError');
                const message = isTimeout
                    ? 'Azure AI Search indexing request timed out'
                    : err.code || err.message || 'Azure AI Search indexing error';

                node.status.failed(message);

                let herror = err;
                if (isTimeout) {
                    const timeoutError = new Error('Azure AI Search indexing request timed out');
                    timeoutError.name = 'AzureAiSearchTimeoutError';
                    timeoutError.code = 'REQUEST_TIMEOUT';
                    timeoutError.cause = err;
                    herror = timeoutError;
                }

                if (done) done(herror);
                else node.error(herror, msg);
            } finally {
                if (batchController) pending.delete(batchController);
            }
        });
    }

    RED.nodes.registerType('azure-ai-search-sync', AzureAiSearchSyncNode);
};

module.exports.TYPES = TYPES;
module.exports.buildBatches = buildBatches;
