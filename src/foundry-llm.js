'use strict';

// The types each typed field offers in the editor. A configured type outside these
// fails clearly before anything is evaluated or requested.
const TYPES = {
    endpoint: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    model: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    instructions: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    input: ['msg', 'flow', 'global', 'str', 'json', 'jsonata', 'env'],
    output: ['msg', 'flow', 'global'],
    metadataTarget: ['msg', 'flow', 'global'],
};

module.exports = function (RED) {
    const OpenAIModule = require('openai');
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const { targetValue, validateDistinctTargets, writeTarget } = require('./lib/output')(RED);
    const safety = require('./lib/http-safety');

    const OpenAI = OpenAIModule.OpenAI || OpenAIModule.default || OpenAIModule;
    const FOUNDRY_SCOPE = 'https://ai.azure.com/.default';

    function normalizeBaseUrl(value) {
        if (typeof value !== 'string' || !value.trim()) {
            throw new Error('Foundry endpoint is missing');
        }

        let endpoint;
        try {
            endpoint = new URL(value.trim());
        } catch {
            throw new Error('Foundry endpoint must be a valid HTTPS URL');
        }

        if (endpoint.protocol !== 'https:') {
            throw new Error('Foundry endpoint must use HTTPS');
        }
        safety.rejectUserInfo(endpoint, 'Foundry endpoint');

        endpoint.search = '';
        endpoint.hash = '';
        endpoint.pathname = endpoint.pathname.replace(/\/+$/, '');

        if (endpoint.pathname.endsWith('/openai/v1/responses')) {
            endpoint.pathname = endpoint.pathname.slice(0, -'/responses'.length);
        } else if (!endpoint.pathname.endsWith('/openai/v1')) {
            endpoint.pathname += '/openai/v1';
        }

        endpoint.pathname += '/';
        return endpoint.toString();
    }

    // With "user items only" (SEC-AZAI-13), an input array may hold only user messages: no
    // system or developer items next to the configured Instructions, and no other item types.
    function checkUserItems(items) {
        items.forEach((item, index) => {
            const isUserMessage =
                item &&
                typeof item === 'object' &&
                !Array.isArray(item) &&
                item.role === 'user' &&
                (item.type === undefined || item.type === 'message');
            if (!isUserMessage) {
                throw safety.createError(
                    `Input item ${index + 1} is not a user message; only role 'user' items are accepted`,
                    'INPUT_ROLE_NOT_ALLOWED',
                );
            }
        });
    }

    function normalizeInput(value, userItemsOnly) {
        if (value === undefined || value === null) {
            throw new Error('LLM input is missing');
        }

        if (Buffer.isBuffer(value)) return value.toString('utf8');
        if (Array.isArray(value)) {
            if (userItemsOnly) checkUserItems(value);
            return value;
        }
        if (typeof value === 'string') return value;
        if (typeof value === 'object') return JSON.stringify(value);

        return String(value);
    }

    function readOutputText(response) {
        if (response && typeof response.output_text === 'string') {
            return response.output_text;
        }

        const parts = [];
        const outputItems = response && Array.isArray(response.output) ? response.output : [];

        for (const item of outputItems) {
            const contentItems = item && Array.isArray(item.content) ? item.content : [];
            for (const content of contentItems) {
                if (content && typeof content.text === 'string') parts.push(content.text);
            }
        }

        return parts.join('\n');
    }

    function toFiniteNumber(value, name, options) {
        if (value === undefined || value === null || value === '') return undefined;

        const number = Number(value);
        if (!Number.isFinite(number)) throw new Error(`${name} must be a finite number`);
        if (options && options.integer && !Number.isInteger(number)) {
            throw new Error(`${name} must be an integer`);
        }
        if (options && options.min !== undefined && number < options.min) {
            throw new Error(`${name} must be at least ${options.min}`);
        }
        if (options && options.max !== undefined && number > options.max) {
            throw new Error(`${name} must be at most ${options.max}`);
        }

        return number;
    }

    function normalizeSdkError(err) {
        const statusCode = err && (err.status || err.statusCode);
        const requestId = err && (err.request_id || err.requestId || err._request_id);
        const code = err && (err.code || err.type || err.name);
        let message = err && err.message ? err.message : 'Azure Foundry request failed';
        const ownCode =
            err &&
            ['RESPONSE_TOO_LARGE', 'REQUEST_TIMEOUT', 'REDIRECT_NOT_ALLOWED'].includes(err.code)
                ? err.code
                : undefined;

        if (statusCode === 401 && !message.includes(FOUNDRY_SCOPE)) {
            message +=
                ` Authentication must use audience ${FOUNDRY_SCOPE.replace('/.default', '')}; ` +
                'verify the endpoint, identity, role assignment, and token validity.';
        }

        const wrapped = new Error(message);
        wrapped.name = (err && err.name) || 'AzureFoundryError';
        wrapped.statusCode = statusCode;
        wrapped.code = ownCode || code;
        wrapped.requestId = requestId;
        wrapped.cause = err;

        if (err && err.error) wrapped.details = err.error;
        else if (err && err.body) wrapped.details = err.body;

        return wrapped;
    }

    function AzureFoundryLlmNode(config) {
        RED.nodes.createNode(this, config);

        this.name = config.name;
        this.configNode = RED.nodes.getNode(config.config);
        this.endpoint = config.endpoint;
        this.endpointType = config.endpointType || 'str';
        this.model = config.model;
        this.modelType = config.modelType || 'str';
        this.instructions = config.instructions;
        this.instructionsType = config.instructionsType || 'str';
        this.input = config.input || 'payload';
        this.inputType = config.inputType || 'msg';
        this.output = targetValue(config.output);
        this.metadataTarget = targetValue(config.metadataTarget);
        this.metadataTargetType = config.metadataTargetType || 'msg';
        this.outputType =
            typeof config.outputType === 'string' && config.outputType.trim()
                ? config.outputType
                : 'msg';
        this.outputMode = config.outputMode || 'text';
        this.maxOutputTokens = config.maxOutputTokens;
        this.temperature = config.temperature;
        this.maxRetries = config.maxRetries === '' ? 4 : config.maxRetries;
        this.timeoutMs = config.timeoutMs === '' ? 120000 : config.timeoutMs;
        this.includeRawResponse = config.includeRawResponse === true;
        this.enableLogging = config.enableLogging === true;
        this.maxResponseSize = config.maxResponseSize;
        this.allowedHosts = config.allowedHosts || '';
        this.allowedHostsOnly = config.allowedHostsOnly === true;
        this.userItemsOnly = config.userItemsOnly === true;

        const node = this;
        extendNode(node);

        // Close aborts every Foundry request in flight (apart from the SDK's own timeout); input
        // still in progress then completes without status, output or error.
        const pending = new Set();
        let closing = false;
        node.on('close', function () {
            closing = true;
            for (const controller of pending) {
                try {
                    controller.abort();
                } catch (err) {
                    node.warn(`Could not abort an Azure Foundry request: ${err.message}`);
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

                // Unsupported types fail before anything is evaluated or requested. Blank
                // instructions are never evaluated, so their type is not checked.
                for (const [field, label] of [
                    ['endpoint', 'Endpoint'],
                    ['model', 'Model'],
                    ['instructions', 'Instructions'],
                    ['input', 'Input'],
                ]) {
                    const type = node[`${field}Type`];
                    if (
                        (field !== 'instructions' || node.instructions) &&
                        !TYPES[field].includes(type)
                    ) {
                        const err = new Error(`${label} type '${type}' is not supported`);
                        err.code = 'INVALID_CONFIGURATION';
                        throw err;
                    }
                }
                const targets = validateDistinctTargets(
                    [
                        { value: node.output, type: node.outputType, label: 'Target' },
                        {
                            value: node.metadataTarget,
                            type: node.metadataTargetType,
                            label: 'Metadata target',
                        },
                    ],
                    msg,
                );

                node.status.processing('calling Azure Foundry');

                const endpointValue = await node.getTypedProperty(
                    node.endpoint,
                    node.endpointType,
                    msg,
                );
                const modelValue = await node.getTypedProperty(node.model, node.modelType, msg);
                const inputValue = await node.getTypedProperty(node.input, node.inputType, msg);
                const instructionsValue = node.instructions
                    ? await node.getTypedProperty(node.instructions, node.instructionsType, msg)
                    : undefined;
                // The node may have closed while the endpoint, model and input were read; stop
                // before requesting a token or sending.
                if (closing) return finishClosed();

                const baseURL = normalizeBaseUrl(endpointValue);
                // An endpoint from runtime data must name an allowed host (SEC-AZAI-01).
                safety.checkEndpointHost(new URL(baseURL), node.endpointType, {
                    service: 'foundry',
                    allowedHosts: node.allowedHosts,
                    allowedHostsOnly: node.allowedHostsOnly,
                });
                const model = String(modelValue || '').trim();
                if (!model) throw new Error('Model deployment name is missing');

                const input = normalizeInput(inputValue, node.userItemsOnly);
                const maxBytes = safety.toMaxBytes(node.maxResponseSize, 'Max response size', 16);
                const maxOutputTokens = toFiniteNumber(node.maxOutputTokens, 'Max output tokens', {
                    integer: true,
                    min: 1,
                });
                const temperature = toFiniteNumber(node.temperature, 'Temperature', {
                    min: 0,
                    max: 2,
                });
                const maxRetries = toFiniteNumber(node.maxRetries, 'Max retries', {
                    integer: true,
                    min: 0,
                    max: 10,
                });
                const timeout = toFiniteNumber(node.timeoutMs, 'Timeout', {
                    integer: true,
                    min: 1000,
                });

                const requestBody = {
                    model,
                    input,
                };

                if (instructionsValue !== undefined && instructionsValue !== null) {
                    const instructions = String(instructionsValue).trim();
                    if (instructions) requestBody.instructions = instructions;
                }
                if (maxOutputTokens !== undefined) {
                    requestBody.max_output_tokens = maxOutputTokens;
                }
                if (temperature !== undefined) requestBody.temperature = temperature;

                let apiKey;
                if (node.configNode.authType === 'apiKey') {
                    apiKey = node.configNode.getApiKey();
                } else if (node.configNode.authType === 'entra') {
                    apiKey = await node.configNode.getToken(FOUNDRY_SCOPE);
                } else {
                    throw new Error(
                        `Azure Foundry requires Entra ID or API key authentication, but Azure Config uses '${node.configNode.authType}'`,
                    );
                }
                // The node may have closed while the Entra token was requested; start no SDK call.
                if (closing) return finishClosed();

                // Each attempt refuses redirects, keeps its timeout armed while the body is read and
                // caps the body size (SEC-AZAI-06, SEC-AZAI-11).
                const client = new OpenAI({
                    baseURL,
                    apiKey,
                    maxRetries,
                    timeout,
                    fetch: safety.boundedFetch((url, init) => fetch(url, init), {
                        // Without a configured timeout the SDK's own default (10 min) applies.
                        timeoutMs: timeout || 600000,
                        maxBytes,
                        label: 'Azure Foundry response',
                    }),
                });

                if (node.enableLogging) {
                    const inputSize =
                        typeof input === 'string' ? input.length : JSON.stringify(input).length;
                    node.log(
                        `Calling Azure Foundry model '${model}' with ${inputSize} input characters ` +
                            `(maxRetries=${maxRetries}, timeoutMs=${timeout})`,
                    );
                }

                // Close aborts the request through this signal. A response that settled before
                // the abort (or whose abort failed) is checked below, before the output write.
                const response = await client.responses.create(requestBody, {
                    signal: controller.signal,
                });
                if (closing) return finishClosed();
                const outputText = readOutputText(response);

                if (node.output && node.outputMode === 'text' && !outputText) {
                    throw new Error('Azure Foundry returned no text output');
                }

                const outputValue = node.outputMode === 'response' ? response : outputText;

                await writeTarget(node, targets[0].value, targets[0].type, msg, outputValue, {
                    isClosing: () => closing,
                });
                if (closing) return finishClosed();

                const metadata = {
                    id: response.id,
                    requestId: response._request_id,
                    model: response.model || model,
                    status: response.status,
                    usage: response.usage,
                    outputText,
                    maxRetries,
                    timeoutMs: timeout,
                };

                if (node.includeRawResponse) metadata.response = response;
                await writeTarget(node, targets[1].value, targets[1].type, msg, metadata, {
                    isClosing: () => closing,
                });
                if (closing) return finishClosed();

                send(msg);
                if (done) done();

                if (closing) return;
                node.status.succeeded('response received', {
                    next: () => node.status.waiting('waiting for input'),
                });
            } catch (err) {
                if (closing) return finishClosed();
                const normalized = normalizeSdkError(err);
                const statusText = normalized.statusCode
                    ? `HTTP ${normalized.statusCode}`
                    : normalized.code || normalized.message || 'Azure Foundry error';

                node.status.failed(statusText);

                if (node.enableLogging && normalized.requestId) {
                    node.warn(`Azure Foundry request ID: ${normalized.requestId}`);
                }

                if (done) done(normalized);
                else node.error(normalized, msg);
            } finally {
                pending.delete(controller);
            }
        });
    }

    RED.nodes.registerType('azure-foundry-llm', AzureFoundryLlmNode);
};

module.exports.TYPES = TYPES;
