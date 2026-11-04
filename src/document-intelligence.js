// The types each typed field offers in the editor (Phase 2.9). A configured type outside these
// fails clearly before anything is evaluated or requested.
const TYPES = {
    endpoint: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    modelId: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    documentData: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    output: ['msg', 'flow', 'global'],
};

module.exports = function (RED) {
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);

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
        this.output = config.output;
        this.outputType = config.outputType || 'msg';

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
                if (!TYPES.output.includes(node.outputType)) {
                    throw new Error(`Unsupported target property type: ${node.outputType}`);
                }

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

                const baseUrl = String(endpointRaw || '')
                    .trim()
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

                const initialResponse = await fetch(targetUrl.toString(), {
                    method: 'POST',
                    headers: {
                        ...authHeaders,
                        'Content-Type': contentType,
                    },
                    body: body,
                    signal: controller.signal,
                });

                if (!initialResponse.ok) {
                    const errData = await initialResponse.text();
                    throw new Error(`Analyze API error ${initialResponse.status}: ${errData}`);
                }
                if (closing) return finishClosed();

                const operationLocation = initialResponse.headers.get('Operation-Location');
                if (!operationLocation) {
                    throw new Error('Did not receive Operation-Location header from Azure');
                }

                node.status.processing('analyzing...');

                let resultData = null;
                let isCompleted = false;

                while (!isCompleted) {
                    await wait(2000, controller.signal);
                    // Close normally ends the wait early; if its abort failed, stop here instead.
                    if (closing) return finishClosed();

                    const pollResponse = await fetch(operationLocation, {
                        method: 'GET',
                        headers: authHeaders,
                        signal: controller.signal,
                    });

                    if (!pollResponse.ok) {
                        const errData = await pollResponse.text();
                        throw new Error(`Polling API error ${pollResponse.status}: ${errData}`);
                    }

                    resultData = await pollResponse.json();
                    if (closing) return finishClosed();

                    if (resultData.status === 'succeeded') isCompleted = true;
                    else if (resultData.status === 'failed')
                        throw new Error(
                            `Document analysis failed: ${JSON.stringify(resultData.error)}`,
                        );
                }

                var docDetails = {
                    action: 'analyze',
                    status: 'succeeded',
                    modelId: modelRaw,
                    analysis: resultData,
                };

                await node.setTypedProperty(node.output, node.outputType, msg, docDetails);
                if (closing) return finishClosed();

                node.status.succeeded('analysis complete');
                send(msg);

                if (done) done();
            } catch (err) {
                if (closing) return finishClosed();
                node.status.failed(err.code || err.message || 'Azure API error');
                if (done) done(err);
                else node.error(err, msg);
            } finally {
                pending.delete(controller);
            }
        });
    }

    RED.nodes.registerType('azure-document-intelligence', AzureDocumentIntelligenceNode);
};

module.exports.TYPES = TYPES;
