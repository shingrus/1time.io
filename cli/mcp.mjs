import {mkdir, mkdtemp, open, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {ProtocolConstants, getRandomString, normalizeOrigin} from './protocol.mjs';
import {
    abortableSleep,
    cliVersion,
    createSecretLink,
    createSecretRequest,
    formatViewsLeft,
    getRequestStatus,
    parseExpiresIn,
    parseReadableLink,
    parseViews,
    revealSecret,
} from './lib.mjs';

const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const versionMetaKey = 'io.modelcontextprotocol/protocolVersion';
const serverInfoMetaKey = 'io.modelcontextprotocol/serverInfo';
const listTtlMs = 3600000;
const maxPendingRequests = 20;
const minStatusIntervalMs = 30000;
const maxRequestExpiresInSeconds = 7 * 24 * 60 * 60;

const buildInstructions = (returnPlaintext) => 'Three jobs: send a secret as a one-time link (send_secret); ask a person for a secret (request_secret, then collect_answer); read a one-time link (read_secret). '
    + (returnPlaintext
        ? 'Received secrets are returned to the model as text (the server was started with --return-plaintext).'
        : 'Received secrets are saved to a local owner-only file and are not shown to the model unless the server was started with --return-plaintext.');

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isValidId = (id) => typeof id === 'string' || Number.isInteger(id);

function rpcError(id, code, message, data) {
    return {jsonrpc: '2.0', id, error: {code, message, ...(data !== undefined && {data})}};
}

function toolError(text) {
    return {content: [{type: 'text', text}], isError: true};
}

function toolText(text) {
    return {content: [{type: 'text', text}], isError: false};
}

const isCancelled = (call) => call.signal.aborted && !call.committed;
const abortError = () => Object.assign(new Error('Aborted'), {code: 'ABORTED'});

function buildTools(returnPlaintext) {
    const deliveryNote = returnPlaintext
        ? 'This server returns the secret text to the model.'
        : 'This server saves the secret to a local owner-only file and returns only the file path; the model does not see the secret.';

    return [
        {
            name: 'send_secret',
            title: 'Send a secret',
            description: 'Creates a one-time link that shows the secret once. The secret passes through the model that calls this tool, so use it for secrets the model already has.',
            inputSchema: {
                type: 'object',
                properties: {
                    secret: {type: 'string', description: 'The secret text to share.'},
                    expires_in: {type: 'string', description: 'Lifetime, for example 23h, 2d or 2d23h. Default 1d, maximum 30d.'},
                    views: {type: 'integer', description: 'How many times the link can be opened, 1 to 10. Default 1.'},
                },
                required: ['secret'],
                additionalProperties: false,
            },
            annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true},
        },
        {
            name: 'request_secret',
            title: 'Request a secret',
            description: 'Creates a request link for a person to type a secret into. Give the link to the person, then call collect_answer with the returned request_id.',
            inputSchema: {
                type: 'object',
                properties: {
                    note: {type: 'string', description: 'Message shown to the person, at most 80 characters.'},
                    expires_in: {type: 'string', description: 'Lifetime, for example 23h, 2d or 2d23h. Default 1d, maximum 7d.'},
                },
                additionalProperties: false,
            },
            annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true},
        },
        {
            name: 'collect_answer',
            title: 'Collect the answer to a request',
            description: `Waits for the answer to a request made with request_secret and reads it once. It checks the server at most every 30 seconds and may return "No answer yet": call it again to keep waiting. ${deliveryNote}`,
            inputSchema: {
                type: 'object',
                properties: {
                    request_id: {type: 'string', description: 'The request_id returned by request_secret.'},
                },
                required: ['request_id'],
                additionalProperties: false,
            },
            annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true},
        },
        {
            name: 'read_secret',
            title: 'Read a one-time link',
            description: `Reads a one-time secret link from this server's host. The link is consumed by reading: it cannot be opened again. ${deliveryNote}`,
            inputSchema: {
                type: 'object',
                properties: {
                    link: {type: 'string', description: 'A one-time /v/ link.'},
                },
                required: ['link'],
                additionalProperties: false,
            },
            annotations: {readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true},
        },
    ];
}

function checkArguments(args, tool) {
    const {properties, required = []} = tool.inputSchema;
    for (const key of Object.keys(args)) {
        if (!Object.hasOwn(properties, key)) {
            return `Unknown argument: ${key}.`;
        }
    }
    for (const key of required) {
        if (args[key] === undefined) {
            return `Missing argument: ${key}.`;
        }
    }
    for (const [key, value] of Object.entries(args)) {
        const type = properties[key].type;
        if (type === 'string' && typeof value !== 'string') {
            return `Argument ${key} must be a string.`;
        }
        if (type === 'integer' && !Number.isInteger(value)) {
            return `Argument ${key} must be an integer.`;
        }
    }

    return null;
}

export function createMcpServer({
    host,
    returnPlaintext = false,
    outDir,
    fetchImpl = fetch,
    sleep = abortableSleep,
    now = Date.now,
    retryDelayMs,
}) {
    const origin = normalizeOrigin(host || ProtocolConstants.defaultHost);
    const client = {source: 'mcp', userAgent: `1time-mcp/${cliVersion}`};
    const tools = buildTools(returnPlaintext);
    const instructions = buildInstructions(returnPlaintext);
    const pending = new Map();
    let defaultDirPromise = null;

    const serverInfoMeta = {[serverInfoMetaKey]: {name: '1time', version: cliVersion}};

    async function prepareDirectory() {
        if (outDir) {
            const dir = resolve(outDir);
            await mkdir(dir, {recursive: true, mode: 0o700});
            return dir;
        }
        defaultDirPromise ??= mkdtemp(join(tmpdir(), '1time-'));
        try {
            return await defaultDirPromise;
        } catch (error) {
            defaultDirPromise = null;
            throw error;
        }
    }

    async function createSecretFile() {
        for (let attempt = 0; ; attempt++) {
            try {
                const dir = await prepareDirectory();
                const path = join(dir, `secret-${getRandomString(8)}.txt`);
                return {path, handle: await open(path, 'wx', 0o600)};
            } catch (error) {
                if (outDir || attempt > 0) {
                    throw error;
                }
                defaultDirPromise = null;
            }
        }
    }

    async function deliverSecret(readSecret, call, {withViews}) {
        if (returnPlaintext) {
            call.committed = true;
            return {result: toolText((await readSecret()).secret), consumed: true};
        }

        let file;
        try {
            file = await createSecretFile();
        } catch (error) {
            return {result: toolError(`Could not create a file for the secret (${error.message}). Nothing was read.`), consumed: false};
        }

        try {
            if (call.signal.aborted) {
                await file.handle.close();
                await rm(file.path, {force: true});
                throw abortError();
            }
            call.committed = true;
            let received;
            try {
                received = await readSecret();
            } catch (error) {
                await file.handle.close();
                await rm(file.path, {force: true});
                throw error;
            }

            try {
                await file.handle.writeFile(received.secret);
            } catch (error) {
                await rm(file.path, {force: true});
                return {result: toolError(`The secret was read but could not be saved (${error.message}). It cannot be recovered.`), consumed: true};
            }

            const saved = `Secret saved to ${file.path} (owner-only file). It was not shown to the model. Use it from the file and delete the file when done.`;
            return {result: toolText(withViews ? `${saved}\n${formatViewsLeft(received.viewsLeft, 'view').trim()}` : saved), consumed: true};
        } finally {
            await file.handle.close().catch(() => {});
        }
    }

    async function sendSecret(args) {
        if (args.secret.length === 0) {
            return toolError('Argument secret must not be empty.');
        }
        const expiresInSeconds = parseExpiresIn(args.expires_in);
        const views = parseViews(args.views === undefined ? undefined : String(args.views));
        const link = await createSecretLink({host: origin, secret: args.secret, expiresInSeconds, views, fetchImpl, client});

        return toolText(`${link}\nOpens ${views} ${views === 1 ? 'time' : 'times'}; expires in ${args.expires_in ?? '1d'}.`);
    }

    async function requestSecret(args) {
        for (const [id, entry] of pending) {
            if (entry.request.expiresAt <= now()) {
                pending.delete(id);
            }
        }
        if (pending.size >= maxPendingRequests) {
            return toolError('Too many open requests. Collect or wait for the existing ones.');
        }
        const expiresInSeconds = parseExpiresIn(args.expires_in, maxRequestExpiresInSeconds, '7d');
        const request = await createSecretRequest({host: origin, note: args.note, expiresInSeconds, fetchImpl, client, now: now()});
        pending.set(request.id, {request, lastCheckedAt: now(), busy: false});

        return toolText([
            `Request link (give it to the person who has the secret): ${request.requestLink}`,
            `request_id: ${request.id}`,
            `Expires: ${new Date(request.expiresAt).toISOString()}`,
            'Call collect_answer with this request_id to wait for the answer. The request is held in this server\'s memory: if the server restarts, the answer cannot be collected.',
        ].join('\n'));
    }

    const unknownRequest = () => toolError('Unknown request_id. Requests are kept only while this server process runs.');

    async function collectOnce(requestId, entry, call) {
        const {signal} = call;
        if (pending.get(requestId) !== entry) {
            return unknownRequest();
        }
        if (signal.aborted) {
            throw abortError();
        }

        const waitMs = entry.lastCheckedAt + minStatusIntervalMs - now();
        if (waitMs > 0) {
            await sleep(waitMs, signal);
        }
        if (signal.aborted) {
            throw abortError();
        }

        entry.lastCheckedAt = now();
        const {request} = entry;
        let status;
        try {
            status = await getRequestStatus({origin: request.origin, id: request.id, fetchImpl, client, signal});
        } catch (error) {
            if (signal.aborted) {
                throw abortError();
            }
            return toolError(`Could not check the request (${error.message}). Call collect_answer again.`);
        }

        if (status === 'gone') {
            pending.delete(requestId);
            return toolError('The request expired or was cancelled before an answer arrived.');
        }
        if (status === 'waiting') {
            if (now() >= request.expiresAt) {
                pending.delete(requestId);
                return toolError('The request expired without an answer.');
            }
            return toolText(`No answer yet. The request expires ${new Date(request.expiresAt).toISOString()}. Call collect_answer again to keep waiting.`);
        }

        try {
            const {result, consumed} = await deliverSecret(
                () => revealSecret({host: origin, link: request.answerLink, fetchImpl, client, retryDelayMs}),
                call,
                {withViews: false},
            );
            if (consumed) {
                pending.delete(requestId);
            }
            return result;
        } catch (error) {
            if (error.code === 'ANSWER_UNAVAILABLE') {
                pending.delete(requestId);
                return toolError(error.message);
            }
            return toolError(`The answer is there but reading it failed (${error.message}). Call collect_answer again.`);
        }
    }

    function collectAnswer(args, call) {
        const requestId = args.request_id;
        const entry = pending.get(requestId);
        if (!entry) {
            return unknownRequest();
        }
        if (entry.busy) {
            return toolError('Another collect_answer call for this request is already waiting. Use its result.');
        }
        entry.busy = true;

        return collectOnce(requestId, entry, call).finally(() => {
            entry.busy = false;
        });
    }

    async function readSecretLink(args, call) {
        const link = parseReadableLink(args.link, origin);
        if (link.origin !== origin) {
            return toolError(`This server reads links from ${origin} only.`);
        }

        return (await deliverSecret(() => revealSecret({host: origin, link: args.link, fetchImpl, client, retryDelayMs}), call, {withViews: true})).result;
    }

    const handlers = {
        send_secret: sendSecret,
        request_secret: requestSecret,
        collect_answer: collectAnswer,
        read_secret: readSecretLink,
    };

    async function callTool(params, call) {
        const tool = tools.find((candidate) => candidate.name === params.name);
        if (!tool) {
            return {error: [-32602, `Unknown tool: ${params.name}`]};
        }
        if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
            return {error: [-32602, 'Invalid params']};
        }

        const args = params.arguments ?? {};
        const problem = checkArguments(args, tool);
        if (problem) {
            return {result: toolError(problem)};
        }

        try {
            return {result: await handlers[tool.name](args, call)};
        } catch (error) {
            if (isCancelled(call)) {
                return null;
            }
            return {result: toolError(error.message)};
        }
    }

    const discoverResult = () => ({
        supportedVersions: [modernVersion],
        capabilities: {tools: {}},
        instructions,
        ttlMs: listTtlMs,
        cacheScope: 'public',
    });

    const methodNotFound = {error: [-32601, 'Method not found']};

    async function dispatch(method, params, modern, call) {
        switch (method) {
            case 'initialize': {
                if (modern) {
                    return methodNotFound;
                }
                const requested = params.protocolVersion;
                return {result: {
                    protocolVersion: legacyVersions.includes(requested) ? requested : legacyVersions[0],
                    capabilities: {tools: {}},
                    serverInfo: {name: '1time', title: '1time.io', version: cliVersion},
                    instructions,
                }};
            }
            case 'ping':
                return {result: {}};
            case 'server/discover':
                return modern ? {result: discoverResult()} : {error: [-32602, 'Invalid params']};
            case 'tools/list':
                return {result: {tools, ...(modern && {ttlMs: listTtlMs, cacheScope: 'public'})}};
            case 'tools/call':
                if (typeof params.name !== 'string') {
                    return {error: [-32602, 'Invalid params']};
                }
                return callTool(params, call);
            default:
                return methodNotFound;
        }
    }

    async function handleMessage(message, options = {}) {
        const call = options.call ?? {signal: options.signal ?? new AbortController().signal, committed: false};
        if (!isPlainObject(message)) {
            return rpcError(null, -32600, 'Invalid Request');
        }
        if (!('method' in message)) {
            return null;
        }
        const isNotification = !('id' in message);
        if (typeof message.method !== 'string' || (!isNotification && !isValidId(message.id))) {
            return rpcError(null, -32600, 'Invalid Request');
        }
        if (isNotification) {
            return null;
        }

        const {id} = message;
        const params = isPlainObject(message.params) ? message.params : {};
        const version = isPlainObject(params._meta) ? params._meta[versionMetaKey] : undefined;
        const modern = version !== undefined;
        if (modern && version !== modernVersion) {
            return rpcError(id, -32022, 'Unsupported protocol version', {supported: [modernVersion], requested: version});
        }

        let outcome;
        try {
            outcome = await dispatch(message.method, params, modern, call);
        } catch {
            return isCancelled(call) ? null : rpcError(id, -32603, 'Internal error');
        }

        if (!outcome || isCancelled(call)) {
            return null;
        }
        if (outcome.error) {
            const [code, text] = outcome.error;
            return rpcError(id, code, text);
        }

        return {
            jsonrpc: '2.0',
            id,
            result: modern ? {resultType: 'complete', ...outcome.result, _meta: serverInfoMeta} : outcome.result,
        };
    }

    return {handleMessage};
}

export async function runMcpServer({stdin, stdout, stderr, ...options}) {
    const server = createMcpServer(options);
    const inflight = new Map();
    let closed = false;

    const send = (response) => {
        if (!closed && response) {
            stdout.write(`${JSON.stringify(response)}\n`);
        }
    };
    const inflightKey = (id) => `${typeof id}:${id}`;

    const handleLine = async (line) => {
        if (line.trim() === '') {
            return;
        }

        let message;
        try {
            message = JSON.parse(line);
        } catch {
            send(rpcError(null, -32700, 'Parse error'));
            return;
        }

        if (isPlainObject(message) && message.method === 'notifications/cancelled' && !('id' in message)) {
            const requestId = message.params?.requestId;
            if (isValidId(requestId)) {
                const target = inflight.get(inflightKey(requestId));
                if (target && !target.call.committed) {
                    target.controller.abort();
                }
            }
            return;
        }

        const controller = new AbortController();
        const call = {signal: controller.signal, committed: false};
        const key = isPlainObject(message) && isValidId(message.id) ? inflightKey(message.id) : null;
        const entry = {controller, call};
        if (key) {
            inflight.set(key, entry);
        }
        entry.done = (async () => {
            try {
                send(await server.handleMessage(message, {call}));
            } finally {
                if (key && inflight.get(key) === entry) {
                    inflight.delete(key);
                }
            }
        })();
        await entry.done;
    };

    const lines = createInterface({input: stdin, crlfDelay: Infinity});
    lines.on('line', (line) => {
        handleLine(line).catch(() => {
            send(rpcError(null, -32603, 'Internal error'));
        });
    });

    await new Promise((resolveClosed) => lines.once('close', resolveClosed));
    closed = true;
    const committed = [];
    for (const entry of inflight.values()) {
        if (entry.call.committed) {
            committed.push(entry.done);
        } else {
            entry.controller.abort();
        }
    }
    await Promise.allSettled(committed);
}
