// The types each typed field offers in the editor (Phase 2.9). A configured type outside these
// fails clearly before anything is evaluated or requested.
const TYPES = {
    output: ['msg', 'flow', 'global'],
};

// The User ID is configured once, on the email configuration node, which owns its types.
const { userId: USER_ID_TYPES } = require('./email-config').TYPES;

module.exports = function (RED) {
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const safety = require('./lib/http-safety');
    const { GRAPH_ORIGIN } = safety;

    // Graph's maximum page size for messages; msg can never request more (SEC-AZAI-03).
    const MAX_LIMIT = 1000;

    function toLimit(value) {
        const text = typeof value === 'string' ? value.trim() : value;
        const number = Number(text);
        if (
            (typeof text !== 'number' && typeof text !== 'string') ||
            text === '' ||
            !Number.isSafeInteger(number) ||
            number < 1 ||
            number > MAX_LIMIT
        ) {
            throw safety.createError(
                `Email Count must be an integer between 1 and ${MAX_LIMIT}`,
                'INVALID_LIMIT',
            );
        }
        return number;
    }

    // Folder discovery for the editor: pages, depth, folder count and time are bounded, and
    // nextLink stays on Graph (SEC-AZAI-07).
    async function getMailFolders(userId, token) {
        var folderDetails = [];
        const encodedUserId = encodeURIComponent(userId);
        const budget = safety.folderBudget();

        async function getChildFolders(url, parentPath, depth) {
            budget.depth(depth);
            const folders = await safety.listGraphCollection(fetch, url, token, budget);

            for (const folder of folders) {
                budget.folder();
                const folderPath = parentPath
                    ? `${parentPath} / ${folder.displayName}`
                    : folder.displayName;

                folderDetails.push({
                    id: folder.id,
                    name: folder.displayName,
                    path: folderPath,
                });

                const id = String(folder.id || '');
                if (folder.childFolderCount > 0 && id && id !== '.' && id !== '..') {
                    await getChildFolders(
                        `${GRAPH_ORIGIN}/v1.0/users/${encodedUserId}/mailFolders/${encodeURIComponent(id)}/childFolders?includeHiddenFolders=true&$top=100&$select=id,displayName,childFolderCount`,
                        folderPath,
                        depth + 1,
                    );
                }
            }
        }

        try {
            await getChildFolders(
                `${GRAPH_ORIGIN}/v1.0/users/${encodedUserId}/mailFolders?includeHiddenFolders=true&$top=100&$select=id,displayName,childFolderCount`,
                '',
                1,
            );
        } finally {
            budget.clear();
        }

        return folderDetails;
    }

    RED.httpAdmin.get(
        '/email-read/folders',
        RED.auth.needsPermission('email-read.read'),
        async function (req, res) {
            try {
                const configNode = RED.nodes.getNode(String(req.query.config || '').trim());

                if (!configNode) {
                    return res.status(400).json({
                        message: 'A deployed Azure Email Config is required',
                    });
                }

                if ((configNode.userIdType || 'str') !== 'str') {
                    return res.status(400).json({
                        message:
                            'Folder loading requires a static User ID / Email in Azure Email Config',
                    });
                }

                const userId = String(configNode.userId || '').trim();
                if (!userId || userId === '.' || userId === '..') {
                    return res.status(400).json({
                        message: 'User ID / Email is required in Azure Email Config',
                    });
                }
                try {
                    safety.checkMailbox(configNode, userId);
                } catch (err) {
                    return res.status(400).json({ message: err.message });
                }

                const accessToken = await configNode.getToken(
                    'https://graph.microsoft.com/.default',
                );

                const folders = await getMailFolders(userId, accessToken);

                res.json(folders);
            } catch (err) {
                RED.log.error(err);
                res.status(500).json({
                    message: err.message || 'Unable to load mail folders',
                });
            }
        },
    );

    function AzureEmailReadNode(config) {
        RED.nodes.createNode(this, config);
        this.name = config.name;
        this.configNode = RED.nodes.getNode(config.config);
        this.dynamic = config.dynamic;
        this.folderId = config.folderId || 'inbox';
        this.folderName = config.folderName || 'Inbox';
        this.limit = config.limit || 10;
        this.downloadAttachments = config.downloadAttachments;
        this.output = config.output;
        this.outputType = config.outputType;
        this.timeoutMs = config.timeoutMs;
        this.maxResponseSize = config.maxResponseSize;

        var node = this;
        extendNode(node);

        // Close aborts every Graph request in flight; input still in progress then completes
        // without status, output or error.
        const pending = new Set();
        let closing = false;
        node.on('close', function () {
            closing = true;
            for (const controller of pending) {
                try {
                    controller.abort();
                } catch (err) {
                    node.warn(`Could not abort a Graph request: ${err.message}`);
                }
            }
            node.status.clear();
        });

        node.on('input', async function (msg, send, done) {
            const controller = new AbortController();
            pending.add(controller);
            let request = null;
            const finishClosed = () => {
                if (done) done();
            };
            try {
                if (!node.configNode) throw new Error('Missing Azure Email configuration');

                // Unsupported types fail before anything is evaluated or requested.
                const userIdType = node.configNode.userIdType || 'str';
                if (!USER_ID_TYPES.includes(userIdType)) {
                    const err = new Error(`User ID type '${userIdType}' is not supported`);
                    err.code = 'INVALID_CONFIGURATION';
                    throw err;
                }
                if (!TYPES.output.includes(node.outputType || 'msg')) {
                    throw new Error(
                        `Unsupported target property type: ${node.outputType || 'msg'}`,
                    );
                }

                const currentFolderId =
                    node.dynamic && msg.email && msg.email.folderId !== undefined
                        ? msg.email.folderId
                        : node.folderId;

                const currentFolderName =
                    node.dynamic && msg.email && msg.email.folderName !== undefined
                        ? msg.email.folderName
                        : node.folderName;

                const currentLimit =
                    node.dynamic && msg.email && msg.email.limit !== undefined
                        ? msg.email.limit
                        : node.limit;

                const currentDownloadAttachments =
                    node.dynamic && msg.email && msg.email.downloadAttachments !== undefined
                        ? msg.email.downloadAttachments
                        : node.downloadAttachments;

                const currentUserId = await node.getTypedProperty(
                    node.configNode.userId,
                    node.configNode.userIdType || 'str',
                    msg,
                );
                if (closing) return finishClosed();

                const normalizedUserId = String(currentUserId || '').trim();
                if (!normalizedUserId) {
                    const err = new Error('User ID / Email resolved to an empty value');
                    err.code = 'INVALID_USER_ID';
                    throw err;
                }
                safety.rejectDotSegment(normalizedUserId, 'User ID / Email', 'INVALID_USER_ID');
                safety.checkMailbox(node.configNode, normalizedUserId);

                const normalizedFolderId = String(currentFolderId || '').trim();
                if (!normalizedFolderId) {
                    const err = new Error('Mail Folder resolved to an empty value');
                    err.code = 'INVALID_FOLDER_ID';
                    throw err;
                }
                // '..' would turn /mailFolders/../messages into every folder (SEC-AZAI-09).
                safety.rejectDotSegment(normalizedFolderId, 'Mail Folder', 'INVALID_FOLDER_ID');
                const limit = toLimit(currentLimit);
                const timeoutMs = safety.toLimit(node.timeoutMs, 'Timeout', 120000, 1000);
                const maxBytes = safety.toMaxBytes(node.maxResponseSize, 'Max response size', 100);

                node.status.processing('authenticating...');

                const accessToken = await node.configNode.getToken(
                    'https://graph.microsoft.com/.default',
                );
                if (closing) return finishClosed();

                node.status.processing('fetching emails...');

                // The query is built from a validated integer only, never from raw msg text.
                const url = new URL(
                    `${GRAPH_ORIGIN}/v1.0/users/${encodeURIComponent(normalizedUserId)}/mailFolders/${encodeURIComponent(normalizedFolderId)}/messages`,
                );
                url.searchParams.set('$top', String(limit));
                if (currentDownloadAttachments) url.searchParams.set('$expand', 'attachments');

                // The deadline stays armed until the body has been read (SEC-AZAI-11).
                request = safety.deadline(controller.signal, timeoutMs, 'Graph request');
                const readOptions = { maxBytes, signal: request.signal, label: 'Graph response' };
                const response = await fetch(url.toString(), {
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        Accept: 'application/json',
                    },
                    signal: request.signal,
                    redirect: 'error',
                });

                if (!response.ok) {
                    const errData = await safety.readBody(response, readOptions);
                    throw new Error(`Graph API error ${response.status}: ${errData}`);
                }

                const data = await safety.readBody(response, { ...readOptions, json: true });
                request.clear();
                request = null;
                if (closing) return finishClosed();

                var emailDetails = {
                    action: 'read',
                    folderId: normalizedFolderId,
                    folderName: currentFolderName,
                    count: data.value ? data.value.length : 0,
                    list: data.value ? data.value : [],
                };

                await node.setTypedProperty(node.output, node.outputType, msg, emailDetails);
                if (closing) return finishClosed();

                send(msg);
                if (done) done();

                node.status.succeeded('finished processing', {
                    next: () => node.status.waiting('waiting for input'),
                });
            } catch (caught) {
                const timedOut = request ? request.timedOut() : false;
                if (closing) return finishClosed();
                const err = timedOut
                    ? safety.createError('Graph request timed out', 'REQUEST_TIMEOUT', {
                          cause: caught,
                      })
                    : safety.normalizeFetchError(caught);
                node.error(err);
                node.status.failed(err.code || err.message || 'Azure Graph error');
                if (done) done(err);
                else node.error(err, msg);
            } finally {
                if (request) request.clear();
                pending.delete(controller);
            }
        });
    }

    RED.nodes.registerType('azure-email-read', AzureEmailReadNode);
};

module.exports.TYPES = TYPES;
