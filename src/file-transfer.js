'use strict';

// The types each typed field offers in the editor. A configured type outside these
// fails clearly before anything is evaluated or changed.
const TYPES = {
    shareName: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    source: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    destination: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    target: ['msg', 'flow', 'global'],
};

module.exports = function (RED) {
    const path = require('path');
    const { extendNode } = require('@faigle/node-red-runtime-utils')(RED);
    const { targetValue, validateTarget, writeTarget } = require('./lib/output')(RED);
    const safety = require('./lib/storage-safety');
    const {
        createError,
        splitFilePath,
        getDirectoryClient,
        ensureDirectory,
        createProgress,
        getFileClient,
        copyFile,
    } = safety;

    function AzureFileTransferNode(config) {
        RED.nodes.createNode(this, config);

        this.configNode = RED.nodes.getNode(config.config);
        this.shareName = config.shareName;
        this.shareNameType = config.shareNameType || 'str';
        this.dynamic = config.dynamic === true;
        this.action = config.action || 'move';
        this.source = config.source;
        this.sourceType = config.sourceType || 'str';
        this.destination = config.destination;
        this.destinationType = config.destinationType || 'str';
        this.target = targetValue(config.target);
        this.targetType = config.targetType || 'msg';
        this.createDir = config.createDir !== false;
        this.baseDirectory = config.baseDirectory;

        const node = this;
        extendNode(node);

        // After close, input still in progress starts no new storage action and completes without
        // status, output or error. An action already started stops only between independent steps
        // (directory levels, the files and listing pages of a tree, or before a file's data steps);
        // once a file's data steps begin, close does not stop them part-way. Close cancels no
        // mutating call. Once the action has changed storage, it then fails with NODE_CLOSING, or
        // with the storage call's own error if one fails after close.
        let closing = false;
        node.on('close', function () {
            closing = true;
            node.status.clear();
        });

        node.on('input', async function (msg, send, done) {
            let progress;
            const finishClosed = () => {
                if (done) done();
            };
            try {
                if (!node.configNode) {
                    throw createError('Missing Azure configuration', 'AZURE_CONFIG_MISSING');
                }

                // Unsupported types fail before anything is evaluated or changed. Dynamic mode
                // ignores the static paths, and a delete never reads its destination (the same test
                // as below), so those types are not checked.
                if (!TYPES.shareName.includes(node.shareNameType)) {
                    throw createError(
                        `Share name type '${node.shareNameType}' is not supported`,
                        'INVALID_CONFIGURATION',
                    );
                }
                if (!node.dynamic) {
                    for (const [field, label] of [
                        ['source', 'Source'],
                        ['destination', 'Destination'],
                    ]) {
                        const type = node[`${field}Type`];
                        if (
                            (field === 'source' ||
                                String(node.action || '').toLowerCase() !== 'delete') &&
                            !TYPES[field].includes(type)
                        ) {
                            throw createError(
                                `${label} type '${type}' is not supported`,
                                'INVALID_CONFIGURATION',
                            );
                        }
                    }
                }

                validateTarget(node.target, node.targetType);

                // The base directory comes only from the configuration (SEC-AZST-05).
                const baseDirectory = safety.normalizeBaseDirectory(node.baseDirectory);
                const timeoutMs = safety.requestTimeoutMs(node.configNode);
                const request = (call) => safety.withDeadline(timeoutMs, null, call);

                const shareNameRaw = await node.getValidatedProperty(
                    node.shareName,
                    node.shareNameType,
                    msg,
                    'Share name',
                    { required: true, trimString: true, code: 'SHARE_NAME_MISSING' },
                );

                let action;
                let sourceRaw;
                let destinationRaw;
                let createDir;

                if (node.dynamic) {
                    if (!msg.file || typeof msg.file !== 'object') {
                        throw createError(
                            'Dynamic action requested but msg.file is missing',
                            'FILE_MISSING',
                        );
                    }
                    action = msg.file.action;
                    sourceRaw = msg.file.source;
                    destinationRaw = msg.file.destination;
                    createDir = msg.file.createDir === true;
                } else {
                    action = node.action;
                    sourceRaw = await node.getValidatedProperty(
                        node.source,
                        node.sourceType,
                        msg,
                        'Source path',
                        { required: true, trimString: true, code: 'SOURCE_PATH_MISSING' },
                    );
                    if (String(action || '').toLowerCase() !== 'delete') {
                        destinationRaw = await node.getValidatedProperty(
                            node.destination,
                            node.destinationType,
                            msg,
                            'Destination path',
                            { required: true, trimString: true, code: 'DESTINATION_PATH_MISSING' },
                        );
                    }
                    createDir = node.createDir;
                }

                action = String(action || '')
                    .trim()
                    .toLowerCase();
                if (!['copy', 'move', 'delete'].includes(action)) {
                    throw createError(
                        `Unknown action type: ${action || '<empty>'}`,
                        'INVALID_ACTION',
                    );
                }

                // The node may have closed while the share and paths were read.
                if (closing) return finishClosed();
                const shareName = safety.validateShareName(shareNameRaw);
                const sourcePath = safety.normalizePath(sourceRaw, 'Source path', {
                    missingCode: 'PATH_MISSING',
                });
                safety.assertInsideBase(sourcePath, baseDirectory, 'Source path');
                let destinationPath = null;
                if (action !== 'delete') {
                    destinationPath = safety.normalizePath(destinationRaw, 'Destination path', {
                        missingCode: 'PATH_MISSING',
                    });
                    safety.assertInsideBase(destinationPath, baseDirectory, 'Destination path');
                }

                const serviceClient = node.configNode.getClient();
                const shareClient = serviceClient.getShareClient(shareName);
                const sourceFileClient = getFileClient(shareClient, sourcePath);

                if (destinationPath && sourcePath === destinationPath) {
                    const parsed = path.posix.parse(sourcePath);
                    await writeTarget(
                        node,
                        node.target,
                        node.targetType,
                        msg,
                        {
                            success: true,
                            filetype: 'file',
                            action,
                            source: sourcePath,
                            destination: destinationPath,
                            path: sourcePath,
                            dir: parsed.dir,
                            name: parsed.name,
                            base: parsed.base,
                            ext: parsed.ext,
                        },
                        { merge: true, isClosing: () => closing },
                    );
                    if (closing) return finishClosed();
                    node.status.info('Source and Destination are identical');
                    send(msg);
                    if (done) done();
                    return;
                }

                node.status.processing(`${action}...`);
                progress = createProgress(action === 'copy' ? 'Copy' : 'Move', () => closing);

                if (action === 'copy' || action === 'move') {
                    const destinationFilePath = splitFilePath(destinationPath);
                    if (createDir) {
                        await ensureDirectory(
                            shareClient,
                            destinationFilePath.directoryPath,
                            progress,
                            request,
                        );
                        progress.boundary();
                    }

                    if (action === 'copy') {
                        const destinationFileClient = getDirectoryClient(
                            shareClient,
                            destinationFilePath.directoryPath,
                        ).getFileClient(destinationFilePath.fileName);
                        await copyFile(sourceFileClient, destinationFileClient, progress, request);
                    } else {
                        await progress.mutate(() =>
                            request((signal) =>
                                sourceFileClient.rename(destinationPath, {
                                    replaceIfExists: true,
                                    ignoreReadOnly: true,
                                    abortSignal: signal,
                                }),
                            ),
                        );
                    }
                }

                let deleted;
                if (action === 'delete') {
                    const response = await progress.mutate(() =>
                        request((signal) =>
                            sourceFileClient.deleteIfExists({ abortSignal: signal }),
                        ),
                    );
                    deleted = response.succeeded === true;
                }

                if (closing) return finishClosed();
                const resultingPath = destinationPath || sourcePath;
                const parsed = path.posix.parse(resultingPath);
                const file = {
                    filetype: 'file',
                    action,
                    source: sourcePath,
                    destination: destinationPath,
                    path: resultingPath,
                    dir: parsed.dir,
                    name: parsed.name,
                    base: parsed.base,
                    ext: parsed.ext,
                };
                if (action === 'delete') file.deleted = deleted;

                progress = null;
                await writeTarget(
                    node,
                    node.target,
                    node.targetType,
                    msg,
                    { ...file, success: true },
                    {
                        merge: true,
                        isClosing: () => closing,
                    },
                );
                if (closing) return finishClosed();

                if (action === 'copy') node.status.succeeded(`Copied ${file.base}`);
                else if (action === 'move') node.status.succeeded(`Moved ${file.base}`);
                else
                    node.status.succeeded(
                        deleted ? `Deleted ${file.base}` : `Not found ${file.base}`,
                    );

                send(msg);
                if (done) done();
            } catch (err) {
                if (closing) {
                    // An action that had changed storage reports why it is incomplete (the stop or
                    // the storage call's own error); anything else completes quietly.
                    if (progress && progress.changed) {
                        if (done) done(err);
                        else node.error(err, msg);
                        return;
                    }
                    return finishClosed();
                }
                node.status.failed(err.code || err.message || 'Configuration error');
                if (done) done(err);
                else node.error(err, msg);
            }
        });
    }

    RED.nodes.registerType('azure-file-transfer', AzureFileTransferNode);
};

module.exports.TYPES = TYPES;
