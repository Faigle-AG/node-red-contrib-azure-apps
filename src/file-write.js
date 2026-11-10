'use strict';

// The types each typed field offers in the editor. A configured type outside these
// fails clearly before anything is evaluated or changed.
const TYPES = {
    shareName: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    target: ['msg', 'flow', 'global', 'str', 'jsonata', 'env'],
    data: ['msg', 'flow', 'global', 'str', 'json', 'bin', 'jsonata', 'env'],
    output: ['msg', 'flow', 'global'],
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
        MAX_RANGE_SIZE,
    } = safety;

    function normalizeWriteData(value) {
        if (value === undefined) {
            throw createError('Data to write is undefined', 'DATA_MISSING');
        }

        if (Buffer.isBuffer(value)) return value;
        if (value instanceof ArrayBuffer) return Buffer.from(value);
        if (ArrayBuffer.isView(value)) {
            return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
        if (typeof value === 'object' && value !== null) {
            return Buffer.from(JSON.stringify(value), 'utf8');
        }
        return Buffer.from(String(value), 'utf8');
    }

    // Once the file is resized, close does not stop its range uploads part-way (other failures
    // still can).
    // Every call runs with the request deadline (SEC-AZST-08); close aborts none of them.
    async function appendBuffer(fileClient, buffer, progress, request) {
        const exists = await request((signal) => fileClient.exists({ abortSignal: signal }));
        progress.boundary();
        if (!exists) {
            await progress.mutate(() =>
                request((signal) => fileClient.uploadData(buffer, { abortSignal: signal })),
            );
            return;
        }

        const properties = await request((signal) =>
            fileClient.getProperties({ abortSignal: signal }),
        );
        progress.boundary();
        const originalSize = Number(properties.contentLength || 0);
        if (buffer.length === 0) return;

        await progress.mutate(() =>
            request((signal) =>
                fileClient.resize(originalSize + buffer.length, { abortSignal: signal }),
            ),
        );
        progress.changed = true;

        for (let sourceOffset = 0; sourceOffset < buffer.length; sourceOffset += MAX_RANGE_SIZE) {
            const count = Math.min(MAX_RANGE_SIZE, buffer.length - sourceOffset);
            const chunk = buffer.subarray(sourceOffset, sourceOffset + count);
            await request((signal) =>
                fileClient.uploadRange(chunk, originalSize + sourceOffset, count, {
                    abortSignal: signal,
                }),
            );
        }
    }

    function AzureFileWriteNode(config) {
        RED.nodes.createNode(this, config);

        this.configNode = RED.nodes.getNode(config.config);
        this.shareName = config.shareName;
        this.shareNameType = config.shareNameType || 'str';
        this.dynamic = config.dynamic === true;
        this.action = config.action || 'write';
        this.target = config.target;
        this.targetType = config.targetType || 'str';
        this.data = config.data || 'file.data';
        this.dataType = config.dataType || 'msg';
        this.output = targetValue(config.output);
        this.outputType = config.outputType || 'msg';
        this.createDir = config.createDir !== false;
        this.baseDirectory = config.baseDirectory;

        const node = this;
        extendNode(node);

        // True only when the msg data path provably stops at a missing (undefined/null) parent.
        // Reads own data descriptors, so no getter runs again; inherited, accessor or computed
        // parts are treated as uncertain and leave the original error uncoded.
        function hasMissingParent(msg) {
            try {
                const parts = RED.util.normalisePropertyExpression(
                    String(node.data).replace(/^msg\./, ''),
                );
                let current = msg;
                for (const part of parts.slice(0, -1)) {
                    if (typeof part !== 'string' && typeof part !== 'number') return false;
                    const descriptor = Object.getOwnPropertyDescriptor(current, part);
                    if (!descriptor) return !(part in current);
                    if (!('value' in descriptor)) return false;
                    current = descriptor.value;
                    if (current === undefined || current === null) return true;
                    if (typeof current !== 'object') return false;
                }
                return false;
            } catch {
                return false;
            }
        }

        // A msg data path through a missing parent (e.g. file.data without msg.file) throws a
        // TypeError; tag it DATA_MISSING and keep its message as the status text.
        async function getStaticData(msg) {
            try {
                return await node.getTypedProperty(node.data, node.dataType, msg);
            } catch (err) {
                if (
                    node.dataType === 'msg' &&
                    err instanceof TypeError &&
                    !err.code &&
                    hasMissingParent(msg)
                ) {
                    err.code = 'DATA_MISSING';
                    Object.defineProperty(err, 'statusText', { value: err.message });
                }
                throw err;
            }
        }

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
                // ignores the static target and data, so their types are not checked there.
                if (!TYPES.shareName.includes(node.shareNameType)) {
                    throw createError(
                        `Share name type '${node.shareNameType}' is not supported`,
                        'INVALID_CONFIGURATION',
                    );
                }
                if (!node.dynamic) {
                    for (const [field, label] of [
                        ['target', 'Target'],
                        ['data', 'Data'],
                    ]) {
                        const type = node[`${field}Type`];
                        if (!TYPES[field].includes(type)) {
                            throw createError(
                                `${label} type '${type}' is not supported`,
                                'INVALID_CONFIGURATION',
                            );
                        }
                    }
                }

                validateTarget(node.output, node.outputType, 'Output target');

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
                let targetRaw;
                let dataRaw;
                let createDir;

                if (node.dynamic) {
                    if (!msg.file || typeof msg.file !== 'object') {
                        throw createError(
                            'Dynamic action requested but msg.file is missing',
                            'FILE_MISSING',
                        );
                    }

                    action = msg.file.action;
                    targetRaw = msg.file.path;
                    dataRaw = msg.file.data;
                    createDir = msg.file.createDir === true;
                } else {
                    action = node.action;
                    targetRaw = await node.getValidatedProperty(
                        node.target,
                        node.targetType,
                        msg,
                        'Target path',
                        { required: true, trimString: true, code: 'TARGET_PATH_MISSING' },
                    );
                    dataRaw = await getStaticData(msg);
                    createDir = node.createDir;
                }

                action = String(action || '')
                    .trim()
                    .toLowerCase();
                if (action !== 'write' && action !== 'append') {
                    throw createError(
                        `Unknown action type: ${action || '<empty>'}`,
                        'INVALID_ACTION',
                    );
                }
                if (dataRaw === undefined)
                    throw createError('Data to write is undefined', 'DATA_MISSING');

                const shareName = safety.validateShareName(shareNameRaw);
                const targetPath = safety.normalizePath(targetRaw, 'Target path', {
                    missingCode: 'TARGET_PATH_MISSING',
                });
                safety.assertInsideBase(targetPath, baseDirectory, 'Target path');
                const filePath = splitFilePath(targetPath);
                const parsed = path.posix.parse(targetPath);
                const dataBuffer = normalizeWriteData(dataRaw);
                // The node may have closed while the share, path and data were read.
                if (closing) return finishClosed();

                progress = createProgress(action === 'append' ? 'Append' : 'Write', () => closing);
                const serviceClient = node.configNode.getClient();
                const shareClient = serviceClient.getShareClient(shareName);
                const directoryClient = createDir
                    ? await ensureDirectory(shareClient, filePath.directoryPath, progress, request)
                    : getDirectoryClient(shareClient, filePath.directoryPath);
                progress.boundary();
                const fileClient = directoryClient.getFileClient(filePath.fileName);

                node.status.processing(`${action}...`);

                if (action === 'append') {
                    await appendBuffer(fileClient, dataBuffer, progress, request);
                } else {
                    await progress.mutate(() =>
                        request((signal) =>
                            fileClient.uploadData(dataBuffer, { abortSignal: signal }),
                        ),
                    );
                }
                if (closing) return finishClosed();

                const file = {
                    filetype: 'file',
                    path: targetPath,
                    dir: parsed.dir,
                    name: parsed.name,
                    base: parsed.base,
                    ext: parsed.ext,
                };

                progress = null; // Storage has completed; a later output-store failure is not a partial mutation.
                await writeTarget(
                    node,
                    node.output,
                    node.outputType,
                    msg,
                    { ...file, action, success: true },
                    {
                        merge: true,
                        isClosing: () => closing,
                    },
                );
                if (closing) return finishClosed();
                node.status.succeeded(`${action === 'append' ? 'Appended' : 'Wrote'} ${file.base}`);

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
                node.status.failed(
                    err.statusText || err.code || err.message || 'Configuration error',
                );
                if (done) done(err);
                else node.error(err, msg);
            }
        });
    }

    RED.nodes.registerType('azure-file-write', AzureFileWriteNode);
};

module.exports.TYPES = TYPES;
