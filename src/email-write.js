// The types each typed field offers in the editor. A configured type outside these
// fails clearly before anything is evaluated or requested.
const TYPES = {
    to: ['msg', 'flow', 'global', 'str', 'json', 'jsonata', 'env'],
    subject: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    body: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    attachments: ['msg', 'flow', 'global', 'json', 'jsonata'],
    target: ['msg', 'flow', 'global'],
};

// The User ID is configured once, on the email configuration node, which owns its types.
const { userId: USER_ID_TYPES } = require('./email-config').TYPES;

module.exports = function (RED) {
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const { targetValue, validateTarget, writeTarget } = require('./lib/output')(RED);
    const safety = require('./lib/http-safety');

    function AzureEmailWriteNode(config) {
        RED.nodes.createNode(this, config);
        this.name = config.name;
        this.configNode = RED.nodes.getNode(config.config);
        this.dynamic = config.dynamic;
        this.to = config.to;
        this.toType = config.toType || 'msg';
        this.subject = config.subject;
        this.subjectType = config.subjectType || 'msg';
        this.body = config.body;
        this.bodyType = config.bodyType || 'msg';
        this.attachments = config.attachments;
        this.attachmentsType = config.attachmentsType || 'msg';
        this.target = targetValue(config.target);
        this.targetType = config.targetType || 'msg';
        this.timeoutMs = config.timeoutMs;
        this.maxResponseSize = config.maxResponseSize;

        var node = this;
        extendNode(node);

        // Close aborts every Graph request in flight (cooperatively: a send already accepted by
        // Graph is not undone); input still in progress then completes without status, output or
        // error.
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

                // Unsupported types fail before anything is evaluated or requested, outside the
                // attachments read below, which keeps swallowing evaluation errors. Dynamic mode
                // takes the fields from msg.email, and blank attachments are never evaluated, so
                // those types are not checked.
                const userIdType = node.configNode.userIdType || 'str';
                if (!USER_ID_TYPES.includes(userIdType)) {
                    const err = new Error(`User ID type '${userIdType}' is not supported`);
                    err.code = 'INVALID_CONFIGURATION';
                    throw err;
                }
                if (!node.dynamic) {
                    for (const [field, label] of [
                        ['to', 'To'],
                        ['subject', 'Subject'],
                        ['body', 'Body'],
                        ['attachments', 'Attachments'],
                    ]) {
                        const type = node[`${field}Type`];
                        if (
                            (field !== 'attachments' || node.attachments) &&
                            !TYPES[field].includes(type)
                        ) {
                            const err = new Error(`${label} type '${type}' is not supported`);
                            err.code = 'INVALID_CONFIGURATION';
                            throw err;
                        }
                    }
                }

                validateTarget(node.target, node.targetType);

                const userIdRaw = await node.getTypedProperty(
                    node.configNode.userId,
                    node.configNode.userIdType || 'str',
                    msg,
                );

                const currentUserId = String(userIdRaw || '').trim();
                if (!currentUserId) {
                    const error = new Error('User ID / Email resolved to an empty value');
                    error.code = 'INVALID_USER_ID';
                    throw error;
                }
                safety.rejectDotSegment(currentUserId, 'User ID / Email', 'INVALID_USER_ID');
                safety.checkMailbox(node.configNode, currentUserId);
                const timeoutMs = safety.toLimit(node.timeoutMs, 'Timeout', 120000, 1000);
                const maxBytes = safety.toMaxBytes(node.maxResponseSize, 'Max response size', 16);

                const toRaw = node.dynamic
                    ? (msg.email && msg.email.to) || ''
                    : (await node.getTypedProperty(node.to, node.toType, msg)) || '';
                const subjectRaw = node.dynamic
                    ? (msg.email && msg.email.subject) || ''
                    : (await node.getTypedProperty(node.subject, node.subjectType, msg)) || '';
                const bodyRaw = node.dynamic
                    ? (msg.email && msg.email.body) || ''
                    : (await node.getTypedProperty(node.body, node.bodyType, msg)) || '';
                let attachmentsRaw = [];
                try {
                    attachmentsRaw = node.dynamic
                        ? (msg.email && msg.email.attachments) || []
                        : (await node.getTypedProperty(
                              node.attachments,
                              node.attachmentsType,
                              msg,
                          )) || [];
                } catch {
                    attachmentsRaw = [];
                }

                // The node may have closed while the message values were read.
                if (closing) return finishClosed();

                if (!toRaw) throw new Error('Recipient (To) is missing');
                if (!subjectRaw) throw new Error('Subject is missing');
                if (!bodyRaw) throw new Error('Body is missing');

                node.status.processing('authenticating...');

                const accessToken = await node.configNode.getToken(
                    'https://graph.microsoft.com/.default',
                );
                if (closing) return finishClosed();

                node.status.processing('sending email...');

                let toRecipients = [];
                if (typeof toRaw === 'string') {
                    toRecipients = toRaw.split(',').map((email) => ({
                        emailAddress: { address: email.trim() },
                    }));
                } else if (Array.isArray(toRaw)) {
                    toRecipients = toRaw.map((item) => ({
                        emailAddress: {
                            address: item.address || item.emailAddress?.address,
                            ...(item.name && { name: item.name }),
                            ...(item.emailAddress?.name && { name: item.emailAddress.name }),
                        },
                    }));
                } else if (typeof toRaw === 'object' && toRaw !== null) {
                    toRecipients = [
                        {
                            emailAddress: {
                                address: toRaw.address || toRaw.emailAddress?.address,
                                ...(toRaw.name && { name: toRaw.name }),
                                ...(toRaw.emailAddress?.name && { name: toRaw.emailAddress.name }),
                            },
                        },
                    ];
                } else {
                    throw new Error('Invalid format for Recipient (To)');
                }

                let graphAttachments = [];
                if (attachmentsRaw && Array.isArray(attachmentsRaw)) {
                    graphAttachments = attachmentsRaw.map((att) => {
                        let contentBytes;
                        if (Buffer.isBuffer(att.content)) {
                            contentBytes = att.content.toString('base64');
                        } else if (typeof att.content === 'string') {
                            contentBytes = att.content;
                        } else {
                            throw new Error('Attachment content must be a Buffer or Base64 string');
                        }

                        return {
                            '@odata.type': '#microsoft.graph.fileAttachment',
                            name: att.name || 'attachment',
                            contentType: att.contentType || 'application/octet-stream',
                            contentBytes: contentBytes,
                        };
                    });
                }

                const payload = {
                    message: {
                        subject: subjectRaw,
                        body: {
                            contentType: 'HTML',
                            content: bodyRaw,
                        },
                        toRecipients: toRecipients,
                        ...(graphAttachments.length > 0 && {
                            hasAttachments: true,
                            attachments: graphAttachments,
                        }),
                    },
                    saveToSentItems: 'true',
                };

                const url = `${safety.GRAPH_ORIGIN}/v1.0/users/${encodeURIComponent(currentUserId)}/sendMail`;

                // The deadline stays armed until an error body has been read (SEC-AZAI-11).
                request = safety.deadline(controller.signal, timeoutMs, 'Graph request');
                const response = await fetch(url, {
                    method: 'POST',
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        'Content-Type': 'application/json',
                    },
                    body: JSON.stringify(payload),
                    signal: request.signal,
                    redirect: 'error',
                });

                if (!response.ok) {
                    const errData = await safety.readBody(response, {
                        maxBytes,
                        signal: request.signal,
                        label: 'Graph response',
                    });
                    throw new Error(`Graph API error ${response.status}: ${errData}`);
                }
                request.clear();
                request = null;
                if (closing) return finishClosed();

                var emailDetails = {
                    action: 'write',
                    status: 'sent',
                    to: toRaw,
                    subject: subjectRaw,
                    attachmentsCount: graphAttachments.length,
                };

                await writeTarget(
                    node,
                    node.target,
                    node.targetType,
                    msg,
                    { ...emailDetails, success: true },
                    {
                        merge: true,
                        isClosing: () => closing,
                    },
                );
                if (closing) return finishClosed();
                node.status.succeeded('email sent');
                send(msg);

                if (done) done();
            } catch (caught) {
                const timedOut = request ? request.timedOut() : false;
                if (closing) return finishClosed();
                const err = timedOut
                    ? safety.createError('Graph request timed out', 'REQUEST_TIMEOUT', {
                          cause: caught,
                      })
                    : safety.normalizeFetchError(caught);
                node.status.failed(err.code || err.message || 'Azure Graph error');
                if (done) done(err);
                else node.error(err, msg);
            } finally {
                if (request) request.clear();
                pending.delete(controller);
            }
        });
    }

    RED.nodes.registerType('azure-email-write', AzureEmailWriteNode);
};

module.exports.TYPES = TYPES;
