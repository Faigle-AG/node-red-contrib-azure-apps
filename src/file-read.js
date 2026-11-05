'use strict';

// The types each typed field offers in the editor (Phase 2.9). A configured type outside these
// fails clearly before anything is evaluated or read.
const TYPES = {
    shareName: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    source: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    target: ['msg', 'flow', 'global'],
};

module.exports = function (RED) {
    const path = require('path');
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const safety = require('./lib/storage-safety');

    function createError(message, code, cause) {
        const err = new Error(message);
        if (code) err.code = code;
        if (cause) err.cause = cause;
        return err;
    }

    function isNotFound(err) {
        return Boolean(
            err &&
            (err.statusCode === 404 ||
                err.status === 404 ||
                err.code === 'ResourceNotFound' ||
                err.code === 'ParentNotFound'),
        );
    }

    function normalizeAzurePath(value) {
        if (typeof value !== 'string') {
            throw createError('Source path must resolve to a string', 'INVALID_PATH');
        }

        const normalized = value
            .trim()
            .replace(/\\/g, '/')
            .split('/')
            .filter((part) => part !== '')
            .join('/');

        if (!normalized) {
            throw createError('Source path is missing', 'SOURCE_PATH_MISSING');
        }

        const segments = normalized.split('/');
        if (segments.some((segment) => segment === '.' || segment === '..')) {
            throw createError('Source path cannot contain . or .. segments', 'INVALID_PATH');
        }
        safety.assertValidNames(normalized, 'Source path');

        return normalized;
    }

    function resolveActions(action) {
        let runRead = false;
        let runExists = false;
        let runStat = false;

        if (Array.isArray(action)) {
            const actions = action.map((value) => String(value).trim().toLowerCase());
            runRead = actions.includes('read');
            runExists = actions.includes('exists');
            runStat = actions.includes('stat');
        } else if (typeof action === 'string') {
            const actions = action
                .toLowerCase()
                .split(/[\s,+|]+/)
                .filter(Boolean);
            runRead = actions.includes('read');
            runExists = actions.includes('exists');
            runStat = actions.includes('stat');
        } else if (action && typeof action === 'object') {
            runRead = action.read === true;
            runExists = action.exists === true;
            runStat = action.stat === true;
        }

        return { runRead, runExists, runStat };
    }

    function getFileClient(shareClient, filename) {
        const segments = filename.split('/');
        const fileName = segments.pop();
        let directoryClient = shareClient.rootDirectoryClient;

        for (const segment of segments) {
            directoryClient = directoryClient.getDirectoryClient(segment);
        }

        return directoryClient.getFileClient(fileName);
    }

    // Downloads the whole file. With a size limit, the size is taken from the properties (fetched
    // unless a stat already did) before anything is allocated, and the download asks for exactly
    // that many bytes, so the buffer never exceeds the limit (SEC-AZST-02). Without a limit (0)
    // the SDK sizes the buffer itself, as before.
    async function readFile(fileClient, properties, maxBytes, request) {
        if (!maxBytes) {
            return request((signal) =>
                fileClient.downloadToBuffer(0, undefined, { abortSignal: signal }),
            );
        }
        const current =
            properties ||
            (await request((signal) => fileClient.getProperties({ abortSignal: signal })));
        const size = Number(current && current.contentLength);
        if (!Number.isSafeInteger(size) || size < 0) {
            throw createError('File size is unknown; refusing an unbounded read', 'FILE_TOO_LARGE');
        }
        if (size > maxBytes) {
            throw createError(
                `File is ${size} bytes, larger than the maximum read size of ${maxBytes} bytes`,
                'FILE_TOO_LARGE',
            );
        }
        if (size === 0) return Buffer.alloc(0);
        return request((signal) => fileClient.downloadToBuffer(0, size, { abortSignal: signal }));
    }

    function AzureFileReadNode(config) {
        RED.nodes.createNode(this, config);

        this.configNode = RED.nodes.getNode(config.config);
        this.shareName = config.shareName;
        this.shareNameType = config.shareNameType || 'str';
        this.dynamic = config.dynamic === true;
        this.actionRead = config.actionRead;
        this.actionExists = config.actionExists;
        this.actionStat = config.actionStat;
        this.source = config.source;
        this.sourceType = config.sourceType || 'str';
        this.target = config.target || 'file';
        this.targetType = config.targetType || 'msg';
        this.baseDirectory = config.baseDirectory;
        this.maxFileSize = config.maxFileSize;

        const node = this;
        extendNode(node);

        // After close, input still in progress starts no new storage action and completes without
        // status, output or error. Close also aborts the stat, download or existence check in flight.
        const pending = new Set();
        let closing = false;
        node.on('close', function () {
            closing = true;
            for (const controller of pending) {
                try {
                    controller.abort();
                } catch (err) {
                    node.warn(`Could not abort an Azure Files read: ${err.message}`);
                }
            }
            node.status.clear();
        });

        node.on('input', async function (msg, send, done) {
            const controller = new AbortController();
            pending.add(controller);
            const abortSignal = controller.signal;
            const finishClosed = () => {
                if (done) done();
            };
            try {
                if (!node.configNode) {
                    throw createError('Missing Azure configuration', 'AZURE_CONFIG_MISSING');
                }

                // Unsupported types fail before anything is evaluated or read. Dynamic mode ignores
                // the static source, so its type is not checked there.
                if (!TYPES.shareName.includes(node.shareNameType)) {
                    throw createError(
                        `Share name type '${node.shareNameType}' is not supported`,
                        'INVALID_CONFIGURATION',
                    );
                }
                if (!node.dynamic) {
                    for (const [field, label] of [['source', 'Source']]) {
                        const type = node[`${field}Type`];
                        if (!TYPES[field].includes(type)) {
                            throw createError(
                                `${label} type '${type}' is not supported`,
                                'INVALID_CONFIGURATION',
                            );
                        }
                    }
                }
                if (!TYPES.target.includes(node.targetType)) {
                    throw createError(`Unsupported target property type: ${node.targetType}`);
                }

                // Limits and the base directory come only from the configuration (SEC-AZST-02/05).
                const baseDirectory = safety.normalizeBaseDirectory(node.baseDirectory);
                const maxBytes = safety.maxFileSizeBytes(node.maxFileSize);
                const timeoutMs = safety.requestTimeoutMs(node.configNode);
                const request = (call) => safety.withDeadline(timeoutMs, abortSignal, call);

                const currentShareName = await node.getValidatedProperty(
                    node.shareName,
                    node.shareNameType,
                    msg,
                    'Share name',
                    {
                        required: true,
                        trimString: true,
                        code: 'SHARE_NAME_MISSING',
                    },
                );

                let sourcePathRaw;
                let runRead;
                let runExists;
                let runStat;

                if (node.dynamic) {
                    if (!msg.file || msg.file.action === undefined) {
                        throw createError(
                            'Dynamic action requested but msg.file.action is missing',
                            'ACTION_MISSING',
                        );
                    }
                    if (!msg.file || msg.file.path === undefined) {
                        throw createError(
                            'Dynamic action requested but msg.file.path is missing',
                            'SOURCE_PATH_MISSING',
                        );
                    }

                    sourcePathRaw = msg.file.path;
                    ({ runRead, runExists, runStat } = resolveActions(msg.file.action));
                } else {
                    sourcePathRaw = await node.getValidatedProperty(
                        node.source,
                        node.sourceType,
                        msg,
                        'Source path',
                        {
                            required: true,
                            trimString: true,
                            code: 'SOURCE_PATH_MISSING',
                        },
                    );
                    runRead = node.actionRead;
                    runExists = node.actionExists;
                    runStat = node.actionStat;
                }

                // The node may have closed while the share and path were read.
                if (closing) return finishClosed();
                const shareName = safety.validateShareName(currentShareName);
                const filename = normalizeAzurePath(sourcePathRaw);
                safety.assertInsideBase(filename, baseDirectory, 'Source path');
                const parsed = path.posix.parse(filename);

                const file = {
                    filetype: 'file',
                    path: filename,
                    dir: parsed.dir,
                    name: parsed.name,
                    base: parsed.base,
                    ext: parsed.ext,
                };

                const serviceClient = node.configNode.getClient();
                const shareClient = serviceClient.getShareClient(shareName);
                const fileClient = getFileClient(shareClient, filename);

                node.status.processing('processing...');

                const acts = [];
                let fileExists;
                let properties;

                if (runStat) {
                    try {
                        properties = await request((signal) =>
                            fileClient.getProperties({ abortSignal: signal }),
                        );
                        fileExists = true;
                        if (closing) return finishClosed();
                    } catch (err) {
                        if (!isNotFound(err)) throw err;
                        fileExists = false;
                    }
                }

                if (runRead) {
                    if (fileExists === false) {
                        throw createError(`File not found: ${filename}`, 'FILE_NOT_FOUND');
                    }

                    try {
                        file.data = await readFile(fileClient, properties, maxBytes, request);
                        if (closing) return finishClosed();
                        fileExists = true;
                        acts.push('Read');
                    } catch (err) {
                        if (isNotFound(err)) {
                            throw createError(`File not found: ${filename}`, 'FILE_NOT_FOUND', err);
                        }
                        throw err;
                    }
                }

                if (runExists) {
                    if (fileExists === undefined) {
                        fileExists = await request((signal) =>
                            fileClient.exists({ abortSignal: signal }),
                        );
                    }
                    file.exists = fileExists;
                    acts.push(fileExists ? 'Exists' : 'Not Found');
                }

                if (runStat) {
                    if (fileExists) {
                        if (
                            properties.fileAttributes &&
                            properties.fileAttributes.includes('Directory')
                        )
                            file.filetype = 'directory';

                        // An allowlisted copy, never the SDK response object (SEC-AZST-01).
                        file.stats = {
                            size: properties.contentLength,
                            mtime: properties.lastModified,
                            ctime: properties.fileCreatedOn || properties.lastModified,
                            ...safety.pickStats(properties),
                        };
                        acts.push('Stat');
                    } else {
                        file.stats = null;
                        acts.push('Stat (Not Found)');
                    }
                }

                const currentTargetValue = await node.getTypedProperty(
                    node.target,
                    node.targetType,
                    msg,
                );
                if (closing) return finishClosed();
                const currentTarget =
                    currentTargetValue &&
                    typeof currentTargetValue === 'object' &&
                    !Buffer.isBuffer(currentTargetValue)
                        ? currentTargetValue
                        : {};

                await node.setTypedProperty(node.target, node.targetType, msg, {
                    ...currentTarget,
                    ...file,
                });
                if (closing) return finishClosed();

                if (acts.length > 0) node.status.succeeded(acts.join(', '));
                else node.status.info('Did nothing to the file...');

                send(msg);
                if (done) done();
            } catch (err) {
                if (closing) return finishClosed();
                node.status.failed(err.code || err.message || 'Configuration error');
                if (done) done(err);
                else node.error(err, msg);
            } finally {
                pending.delete(controller);
            }
        });
    }

    RED.nodes.registerType('azure-file-read', AzureFileReadNode);
};

module.exports.TYPES = TYPES;
