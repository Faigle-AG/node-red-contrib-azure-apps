'use strict';

// The types each typed field offers in the editor (Phase 2.9). A configured type outside these
// fails clearly before anything is evaluated or requested.
const TYPES = {
    serviceUrl: ['str', 'env'],
};

module.exports = function (RED) {
    const { ShareServiceClient, StorageSharedKeyCredential } = require('@azure/storage-file-share');
    const { DEFAULTS, parseLimit } = require('./lib/storage-safety');

    function createError(message, code, cause) {
        const err = new Error(message);
        if (code) err.code = code;
        if (cause) err.cause = cause;
        return err;
    }

    function normalizeServiceUrl(value) {
        const input = String(value || '').trim();
        if (!input) throw createError('File service URL is missing', 'SERVICE_URL_MISSING');

        if (/^[a-z0-9]{3,24}$/.test(input)) {
            return `https://${input}.file.core.windows.net`;
        }

        let url;
        try {
            url = new URL(input);
        } catch (err) {
            throw createError(
                'File service URL must be a valid HTTPS URL or storage account name',
                'INVALID_SERVICE_URL',
                err,
            );
        }

        if (url.protocol !== 'https:') {
            throw createError('File service URL must use HTTPS', 'INVALID_SERVICE_URL');
        }
        // A SAS or other credential belongs in the authentication credentials, never in the
        // service URL, which is saved in the flow (SEC-AZST-07).
        if (url.search || url.username || url.password) {
            throw createError(
                'File service URL must not contain a query string or user info; enter a SAS ' +
                    'token as the SAS Token credential of the authentication configuration',
                'INVALID_SERVICE_URL',
            );
        }

        url.hash = '';
        url.pathname = url.pathname.replace(/\/+$/, '');
        return url.toString().replace(/\/$/, '');
    }

    function accountNameFromUrl(serviceUrl) {
        try {
            const hostname = new URL(serviceUrl).hostname;
            return hostname.split('.')[0] || '';
        } catch {
            return '';
        }
    }

    // A connection string's file endpoint must use HTTPS (SEC-AZST-04). Every FileEndpoint and
    // DefaultEndpointsProtocol entry is checked before a client exists, the way the SDK reads them
    // (an entry that starts with the key); the client's URL is checked again after creation.
    function assertHttpsConnectionString(connectionString) {
        for (const element of String(connectionString).split(';')) {
            const entry = element.trim();
            const value = entry.slice(entry.indexOf('=') + 1).trim();
            const insecure =
                (entry.startsWith('FileEndpoint') && !/^https:\/\//i.test(value)) ||
                (entry.startsWith('DefaultEndpointsProtocol') && value.toLowerCase() !== 'https');
            if (insecure) {
                throw createError(
                    'The connection string must use an HTTPS file endpoint',
                    'INVALID_SERVICE_URL',
                );
            }
        }
    }

    function assertHttpsClient(client) {
        if (!client || typeof client.url !== 'string') return;
        let protocol;
        try {
            protocol = new URL(client.url).protocol;
        } catch {
            protocol = '';
        }
        if (protocol !== 'https:') {
            throw createError(
                'The connection string must use an HTTPS file endpoint',
                'INVALID_SERVICE_URL',
            );
        }
    }

    function appendSasToken(serviceUrl, sasToken) {
        const token = String(sasToken || '')
            .trim()
            .replace(/^\?/, '');

        if (!token) throw createError('SAS token is missing', 'SAS_TOKEN_MISSING');

        const url = new URL(serviceUrl);
        const params = new URLSearchParams(token);
        for (const [key, value] of params.entries()) url.searchParams.set(key, value);
        return url.toString();
    }

    function AzureFilesConfigNode(config) {
        RED.nodes.createNode(this, config);

        this.name = config.name;
        this.authNode = RED.nodes.getNode(config.auth);
        this.serviceUrl = config.serviceUrl;
        this.serviceUrlType = config.serviceUrlType || 'str';
        this.timeoutMs = config.timeoutMs;

        const node = this;
        let fileServiceClient = null;

        // The longest a single storage request (one SDK call, retries included) may take; the
        // worker nodes abort it then and fail with TIMEOUT (SEC-AZST-08). 0 = no limit.
        node.getRequestTimeoutMs = function () {
            return parseLimit(node.timeoutMs, DEFAULTS.timeoutMs, 'Request timeout');
        };

        node.getClient = function () {
            if (fileServiceClient) return fileServiceClient;
            if (!node.authNode) {
                throw createError(
                    'Missing Azure authentication configuration',
                    'AZURE_CONFIG_MISSING',
                );
            }

            const clientOptions = {
                allowTrailingDot: true,
                allowSourceTrailingDot: true,
            };

            if (node.authNode.authType === 'connectionString') {
                const connectionString = node.authNode.getConnectionString();
                assertHttpsConnectionString(connectionString);
                const client = ShareServiceClient.fromConnectionString(
                    connectionString,
                    clientOptions,
                );
                assertHttpsClient(client);
                fileServiceClient = client;
                return fileServiceClient;
            }

            // Unsupported types fail before the service URL is evaluated. A connection string
            // carries its own endpoint, so the type is not checked there.
            if (!TYPES.serviceUrl.includes(node.serviceUrlType)) {
                throw createError(
                    `Service URL type '${node.serviceUrlType}' is not supported`,
                    'INVALID_CONFIGURATION',
                );
            }

            const serviceUrlRaw = RED.util.evaluateNodeProperty(
                node.serviceUrl,
                node.serviceUrlType,
                node,
                {},
            );
            const serviceUrl = normalizeServiceUrl(serviceUrlRaw);

            switch (node.authNode.authType) {
                case 'entra':
                    clientOptions.fileRequestIntent = 'backup';
                    fileServiceClient = new ShareServiceClient(
                        serviceUrl,
                        node.authNode.getCredential(),
                        clientOptions,
                    );
                    break;

                case 'accountKey': {
                    const accountName =
                        node.authNode.getAccountName() || accountNameFromUrl(serviceUrl);
                    if (!accountName) {
                        throw createError(
                            'Storage account name is missing',
                            'ACCOUNT_NAME_MISSING',
                        );
                    }

                    fileServiceClient = new ShareServiceClient(
                        serviceUrl,
                        new StorageSharedKeyCredential(accountName, node.authNode.getAccountKey()),
                        clientOptions,
                    );
                    break;
                }

                case 'sas':
                    fileServiceClient = new ShareServiceClient(
                        appendSasToken(serviceUrl, node.authNode.getSasToken()),
                        undefined,
                        clientOptions,
                    );
                    break;

                case 'apiKey':
                    throw createError(
                        'API key authentication cannot be used with Azure Files',
                        'INVALID_FILE_AUTH_TYPE',
                    );

                default:
                    throw createError(
                        `Unsupported authentication type: ${node.authNode.authType}`,
                        'INVALID_AUTH_TYPE',
                    );
            }

            return fileServiceClient;
        };

        node.on('close', function () {
            fileServiceClient = null;
        });
    }

    RED.nodes.registerType('azure-file-config', AzureFilesConfigNode);
};

module.exports.TYPES = TYPES;
