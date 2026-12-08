import {parseArgs} from 'node:util';
import {readFile, writeFile, stat} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {basename, parse, resolve} from 'node:path';
import {
    ProtocolConstants,
    buildApiUrl,
    createShortToken,
    decryptSecretBytes,
    decryptSecretMessage,
    decryptShortSecretBytes,
    decryptShortSecretMessage,
    deriveShortLink,
    encryptShortSecretBytes,
    encryptShortSecretMessage,
    getRandomString,
    hashSecretKey,
    isShortLinkInWindow,
    normalizeOrigin,
    parseSecretLink,
    shortSaveSchemeVersion,
} from './protocol.mjs';
import {buildRequestLink, createRequestKeys, encryptRequestNote} from './requestProtocol.mjs';

const secretArgWarning = 'Warning: passing the secret in argv may leak via shell history or process listings.\n';
const passphraseArgWarning = 'Warning: passing the passphrase in argv may leak via shell history or process listings.\n';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const secondsPerHour = 60 * 60;
const secondsPerDay = secondsPerHour * 24;
const maxExpiresInSeconds = 30 * secondsPerDay;
const defaultExpiresInSeconds = ProtocolConstants.defaultDuration * secondsPerDay;
const maxRequestExpiresInSeconds = 7 * secondsPerDay;
const maxRequestNoteLength = 80;
const requestRetryDelayMs = 400;
const requestCreateAttempts = 3;
const answerReadTries = 3;
const answerPrefix = 'r.';
const requestKeyLength = ProtocolConstants.randomKeyLen + 2;
const requesterKeyLength = ProtocolConstants.randomKeyLen;
const requestIdLength = ProtocolConstants.storageIdLen + 1;
const answerTokenLength = requestKeyLength + requesterKeyLength + requestIdLength;
const waitStepMs = 30000;
const waitStepAfterTenMinutesMs = 60000;
const waitStepAfterHourMs = 120000;
const tenMinutesMs = 10 * 60 * 1000;
const oneHourMs = 60 * 60 * 1000;
const cancelTimeoutMs = 3000;
const defaultViews = 1;
const maxViews = 10;
// Must equal fileChunkBytes in backend/handlers.go.
const fileChunkBytes = 4 * 1024 * 1024;
const chunkRetryDelaysMs = [1000, 2000, 4000, 8000, 15000];
const saveRetryDelaysMs = [300, 600, 900];
const isRetryableStatus = (status) => status === 408 || status === 429 || (status >= 500 && status <= 599);
// package.json ships in the npm tarball even though it is not in "files".
const {version: cliVersion} = createRequire(import.meta.url)('./package.json');
export {cliVersion};
// Self-reported log markers mirroring the extension's ?src=ext. Not trustworthy
// attribution — anyone can send them — so nothing may gate on them.
const defaultClient = {source: 'cli', userAgent: `1time-cli/${cliVersion}`};

function apiUrl(origin, path, client = defaultClient) {
    return buildApiUrl(origin, `${path}?src=${client.source}`);
}

function write(stream, text) {
    if (text) {
        stream.write(text);
    }
}

export function getHelpText() {
    return `1time v0

Usage:
  1time send [--host <host-or-origin>] [--expires-in <Nd|Nh|NdNh>] [--views <N>] [secret]
  1time read [--host <host-or-origin>] <link>
  1time request [--host <host-or-origin>] [--note <text>] [--expires-in <Nd|Nh|NdNh>] [--wait]
  1time send-file [--host <host-or-origin>] [--expires-in <Nd|Nh|NdNh>] [--views <N>] [--passphrase <passphrase>] <path>
  1time read-file [--host <host-or-origin>] [--passphrase <passphrase>] [--out <path>] <link>
  1time mcp [--host <host-or-origin>] [--return-plaintext] [--out-dir <dir>]
  1time --help

Input precedence for send:
  1. piped stdin
  2. 1TIME_SECRET
  3. positional secret argument (warns because argv is not safe)

Notes:
  - send-file/read-file support optional passphrases via --passphrase or 1TIME_PASSPHRASE
  - --expires-in supports h and d units, for example 23h, 2d, or 2d23h (default 1d, max 30d)
  - request: --expires-in defaults to 1d, max 7d; --note is shown to the person answering (max 80 characters)
  - request --wait prints only the answer on stdout and waits until the request expires
  - --views sets how many times the link can be opened, downloads for files (default 1, max 10)
  - read/read-file report the remaining views on stderr, so stdout stays pipeable
  - mcp serves tools to an AI assistant over stdio; received secrets go to an owner-only file unless --return-plaintext is set
  - http:// is only allowed for loopback hosts such as 127.0.0.1
`;
}

async function readAllStdin(stdin) {
    const chunks = [];
    for await (const chunk of stdin) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }

    return Buffer.concat(chunks).toString('utf8');
}

async function resolveSecret({stdin, env, values, stderr}) {
    if (!stdin.isTTY) {
        const stdinSecret = await readAllStdin(stdin);
        if (stdinSecret.length > 0) {
            return stdinSecret;
        }
    }

    if (env['1TIME_SECRET']) {
        return env['1TIME_SECRET'];
    }

    if (typeof values.secret === 'string' && values.secret.length > 0) {
        write(stderr, secretArgWarning);
        return values.secret;
    }

    throw new Error('Missing secret. Provide it via stdin, 1TIME_SECRET, or a positional argument.');
}

function resolveOptionalPassphrase({env, values, stderr}) {
    if (env['1TIME_PASSPHRASE']) {
        return env['1TIME_PASSPHRASE'];
    }

    if (typeof values.passphrase === 'string' && values.passphrase.length > 0) {
        write(stderr, passphraseArgWarning);
        return values.passphrase;
    }

    return '';
}

export function parseExpiresIn(value, maxSeconds = maxExpiresInSeconds, maxLabel = '30d') {
    if (value === undefined) {
        return defaultExpiresInSeconds;
    }

    const raw = String(value).trim().toLowerCase();
    const match = /^(?:(\d+)d)?(?:(\d+)h)?$/.exec(raw);
    if (!match || (!match[1] && !match[2])) {
        throw new Error(`Invalid expires-in value "${raw}": use d and h units, for example 23h, 2d, or 2d23h.`);
    }

    const totalSeconds = Number(match[1] || 0) * secondsPerDay + Number(match[2] || 0) * secondsPerHour;

    if (totalSeconds <= 0) {
        throw new Error(`Invalid expires-in value "${raw}": duration must be greater than 0.`);
    }

    if (totalSeconds > maxSeconds) {
        throw new Error(`Invalid expires-in value "${raw}": maximum is ${maxLabel}.`);
    }

    return totalSeconds;
}

export function parseViews(value) {
    if (value === undefined) {
        return defaultViews;
    }

    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) {
        throw new Error(`Invalid views value "${raw}": use a whole number between 1 and ${maxViews}.`);
    }

    const views = Number(raw);
    if (views < 1 || views > maxViews) {
        throw new Error(`Invalid views value "${raw}": use a whole number between 1 and ${maxViews}.`);
    }

    return views;
}

async function readJsonBody(response) {
    try {
        return await response.json();
    } catch {
        return undefined;
    }
}

async function postJson({origin, path, payload, fetchImpl, client = defaultClient, query = '', signal}) {
    const response = await fetchImpl(`${apiUrl(origin, path, client)}${query}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': client.userAgent,
        },
        body: JSON.stringify(payload),
        ...(signal && {signal}),
    });

    if (!response.ok) {
        const error = new Error(`Request failed with status ${response.status}`);
        error.status = response.status;
        error.body = await readJsonBody(response);
        throw error;
    }

    return response.json();
}

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
const isExplicitRetry = (error) => error.status === 503 && error.body?.status === 'retry';

async function postJsonWithExplicitRetry(args, {tries, retryDelayMs}) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await postJson(args);
        } catch (error) {
            if (attempt >= tries || !isExplicitRetry(error)) {
                throw error;
            }
            await delay(retryDelayMs);
        }
    }
}

function saveFailure(status) {
    switch (status) {
        case 'clock':
            return new Error('Your device clock seems off. Fix it and try again.');
        case 'exists':
            return new Error('Could not create the link. Try again.');
        case 'error':
            return new Error('The server refused the save. If it is self-hosted, update it to a version that supports short links.');
        default:
            return new Error('Failed to create secret link');
    }
}

async function postSaveSecret(args, retryDelaysMs) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await postJson(args);
        } catch (error) {
            if (attempt >= retryDelaysMs.length || !isExplicitRetry(error)) {
                throw error;
            }
            await delay(retryDelaysMs[attempt]);
        }
    }
}

export async function createSecretLink({host, secret, expiresInSeconds = defaultExpiresInSeconds, views = defaultViews, fetchImpl, client, retryDelaysMs = saveRetryDelaysMs}) {
    const origin = normalizeOrigin(host || ProtocolConstants.defaultHost);
    const token = createShortToken(expiresInSeconds);
    const {encryptedMessage, readTokenHash, id} = await encryptShortSecretMessage(secret, token);
    const data = await postSaveSecret({
        origin,
        path: 'saveSecret',
        payload: {
            secretMessage: encryptedMessage,
            readTokenHash,
            id,
            v: shortSaveSchemeVersion,
            duration: expiresInSeconds,
            views,
        },
        fetchImpl,
        client,
    }, retryDelaysMs);

    if (data.status !== 'ok' || data.newId !== id) {
        throw saveFailure(data.status);
    }

    return `${origin}/v/#${token}`;
}

function packFilePayload(meta, fileBytes) {
    const rawBytes = fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes);
    const metaBytes = textEncoder.encode(JSON.stringify(meta));
    const packed = new Uint8Array(4 + metaBytes.length + rawBytes.length);

    packed[0] = (metaBytes.length >> 24) & 0xff;
    packed[1] = (metaBytes.length >> 16) & 0xff;
    packed[2] = (metaBytes.length >> 8) & 0xff;
    packed[3] = metaBytes.length & 0xff;
    packed.set(metaBytes, 4);
    packed.set(rawBytes, 4 + metaBytes.length);

    return packed;
}

function unpackFilePayload(decryptedBytes) {
    const bytes = decryptedBytes instanceof Uint8Array ? decryptedBytes : new Uint8Array(decryptedBytes);
    if (bytes.byteLength < 4) {
        throw new Error('Encrypted file payload is truncated');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const metaLen = view.getUint32(0);
    const metaEnd = 4 + metaLen;
    if (metaEnd > bytes.byteLength) {
        throw new Error('Encrypted file metadata is invalid');
    }

    const meta = JSON.parse(textDecoder.decode(bytes.subarray(4, metaEnd)));
    return {
        meta,
        fileBytes: bytes.subarray(metaEnd),
    };
}

async function writeFileToAvailablePath(targetPath, fileBytes) {
    for (let attempt = 0; attempt < 1000; attempt++) {
        const {dir, name, ext} = parse(targetPath);
        const suffix = attempt === 0 ? '' : ` (${attempt})`;
        const candidatePath = resolve(dir || '.', `${name}${suffix}${ext}`);
        try {
            await writeFile(candidatePath, fileBytes, {flag: 'wx'});
            return candidatePath;
        } catch (error) {
            if (error?.code === 'EEXIST') {
                continue;
            }
            throw error;
        }
    }

    throw new Error(`Failed to allocate output path for ${targetPath}`);
}

async function postFileChunk({url, buildBody, fetchImpl, retryDelaysMs, isFirstChunk}) {
    let lastError;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
        if (attempt > 0) {
            await new Promise((resolveDelay) => setTimeout(resolveDelay, retryDelaysMs[attempt - 1]));
        }

        let response;
        try {
            response = await fetchImpl(url, {method: 'POST', headers: {'User-Agent': defaultClient.userAgent}, body: buildBody()});
        } catch (error) {
            lastError = error;
            continue;
        }

        if (response.ok) {
            const data = await response.json();
            if (data.status !== 'ok') {
                throw saveFailure(data.status);
            }
            return data;
        }

        lastError = new Error(`Request failed with status ${response.status}`);
        if (!isRetryableStatus(response.status)) {
            if (isFirstChunk && response.status === 400 && (await readJsonBody(response))?.status === 'error') {
                throw saveFailure('error');
            }
            throw lastError;
        }
    }

    throw lastError;
}

async function createFileLink({host, filePath, passphrase = '', expiresInSeconds = defaultExpiresInSeconds, views = defaultViews, fetchImpl, retryDelaysMs = chunkRetryDelaysMs}) {
    const origin = normalizeOrigin(host || ProtocolConstants.defaultHost);
    const fileBytes = await readFile(filePath);
    const meta = {
        name: basename(filePath),
        type: 'application/octet-stream',
        size: fileBytes.length,
    };
    const packed = packFilePayload(meta, fileBytes);
    const token = createShortToken(expiresInSeconds);
    const {encryptedBytes, readTokenHash, id} = await encryptShortSecretBytes(packed, token, passphrase);
    const uploadId = getRandomString(ProtocolConstants.storageIdLen);
    const chunkCount = Math.max(1, Math.ceil(encryptedBytes.length / fileChunkBytes));

    const buildForm = (bytes) => () => {
        const formData = new FormData();
        formData.append('id', id);
        formData.append('readTokenHash', readTokenHash);
        formData.append('v', String(shortSaveSchemeVersion));
        formData.append('duration', String(expiresInSeconds));
        if (views !== 1) {
            formData.append('views', String(views));
        }
        formData.append('file', new Blob([bytes]), 'encrypted.bin');
        return formData;
    };

    let data;
    for (let index = 0; index < chunkCount; index++) {
        const chunk = encryptedBytes.subarray(index * fileChunkBytes, (index + 1) * fileChunkBytes);
        const params = new URLSearchParams({u: uploadId, i: String(index), n: String(chunkCount)});
        data = await postFileChunk({
            url: `${apiUrl(origin, 'saveFile')}&${params}`,
            buildBody: buildForm(chunk),
            fetchImpl,
            retryDelaysMs,
            isFirstChunk: index === 0,
        });
    }

    if (data.newId !== id) {
        throw new Error('Failed to create file link');
    }

    return `${origin}/f/#${token}`;
}

async function readFileLink({host, link, passphrase = '', outPath, cwd = process.cwd(), fetchImpl}) {
    const parsedLink = parseSecretLink(link, host || ProtocolConstants.defaultHost);
    const isShort = parsedLink.format === 'short';
    if (isShort && !isShortLinkInWindow(parsedLink.token)) {
        throw new Error('This file has already been downloaded or has expired.');
    }
    const shortLink = isShort ? await deriveShortLink(parsedLink.token, passphrase) : null;
    const fullSecretKey = `${passphrase}${parsedLink.randomKey}`;

    if (outPath) {
        const resolvedOut = resolve(cwd, outPath);
        try {
            await stat(resolvedOut);
            throw new Error(`Output file already exists: ${resolvedOut}`);
        } catch (error) {
            if (error.message.startsWith('Output file already exists')) {
                throw error;
            }
            // ENOENT is expected — file doesn't exist yet
        }
    }

    const hashedKey = shortLink ? shortLink.readToken : await hashSecretKey(fullSecretKey);
    const response = await fetchImpl(apiUrl(parsedLink.origin, 'getFile'), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'User-Agent': defaultClient.userAgent,
        },
        body: JSON.stringify({
            id: shortLink ? shortLink.id : parsedLink.id,
            hashedKey,
        }),
    });

    if (!response.ok) {
        throw new Error(`Request failed with status ${response.status}`);
    }

    const viewsLeft = parseViewsLeftHeader(response.headers?.get?.('X-1Time-Views-Left'));
    const contentType = response.headers?.get?.('Content-Type') || response.headers?.get?.('content-type') || '';
    if (contentType.includes('application/json')) {
        const data = await response.json();
        if (data.status === 'wrong key') {
            throw new Error('This file link requires the correct passphrase. Provide it via --passphrase or 1TIME_PASSPHRASE.');
        }
        if (data.status === 'no message') {
            throw new Error('This file has already been downloaded or has expired.');
        }
        throw new Error('Failed to read file link');
    }

    const encryptedBuffer = await response.arrayBuffer();
    const encryptedBytes = new Uint8Array(encryptedBuffer);
    const decryptedBytes = shortLink
        ? await decryptShortSecretBytes(encryptedBytes, parsedLink.token, passphrase)
        : await decryptSecretBytes(encryptedBytes, fullSecretKey);
    const {meta, fileBytes} = unpackFilePayload(decryptedBytes);

    if (outPath) {
        const resolvedOut = resolve(cwd, outPath);
        await writeFile(resolvedOut, fileBytes);
        return {outputPath: resolvedOut, meta, viewsLeft};
    }

    const defaultName = basename(meta?.name || 'download.bin');
    const outputPath = await writeFileToAvailablePath(resolve(cwd, defaultName), fileBytes);
    return {outputPath, meta, viewsLeft};
}

function parseViewsLeftHeader(value) {
    // Older backends omit the header; treat that as the consumed one-time case.
    const parsed = Number.parseInt(value ?? '', 10);
    return Number.isNaN(parsed) ? 0 : parsed;
}

export function formatViewsLeft(viewsLeft, noun) {
    if (viewsLeft <= 0) {
        return 'This link is now consumed and has been deleted from the server.\n';
    }

    return `This link has ${viewsLeft} ${viewsLeft === 1 ? noun : `${noun}s`} remaining.\n`;
}

function parseAnswerLink(link, host) {
    const trimmed = String(link || '').trim();
    let origin = normalizeOrigin(host || ProtocolConstants.defaultHost);
    let token = trimmed;

    if (trimmed.includes('://')) {
        let parsed;
        try {
            parsed = new URL(trimmed);
        } catch {
            return null;
        }
        origin = normalizeOrigin(`${parsed.protocol}//${parsed.host}`);
        token = parsed.hash.slice(1);
    } else if (trimmed.startsWith('#')) {
        token = trimmed.slice(1);
    }

    if (!token.startsWith(answerPrefix)) {
        return null;
    }

    const body = token.slice(answerPrefix.length);
    if (body.length !== answerTokenLength || !/^[A-Za-z0-9_-]+$/.test(body)) {
        throw new Error('Invalid answer link');
    }

    return {
        origin,
        requestKey: body.slice(0, requestKeyLength),
        requesterKey: body.slice(requestKeyLength, requestKeyLength + requesterKeyLength),
        id: body.slice(requestKeyLength + requesterKeyLength),
    };
}

async function readAnswer({answerLink, fetchImpl, client, retryDelayMs = requestRetryDelayMs}) {
    const data = await postJsonWithExplicitRetry({
        origin: answerLink.origin,
        path: 'get',
        query: '&r=1',
        payload: {
            id: answerLink.id,
            hashedKey: await hashSecretKey(answerLink.requesterKey),
        },
        fetchImpl,
        client,
    }, {tries: answerReadTries, retryDelayMs});

    if (data.status === 'wrong key') {
        throw codedError('ANSWER_UNAVAILABLE', 'This answer link is damaged.');
    }

    if (data.status === 'no message') {
        throw codedError('ANSWER_UNAVAILABLE', 'No answer to read: it was already read, has not arrived yet, or the request expired.');
    }

    if (data.status !== 'ok' || typeof data.cryptedMessage !== 'string' || data.cryptedMessage.length === 0) {
        throw new Error('Failed to read answer');
    }

    return {secret: await decryptSecretMessage(data.cryptedMessage, answerLink.requestKey), viewsLeft: 0};
}

function assertNotFileLink(link) {
    const trimmed = String(link || '').trim();
    let path = trimmed;
    if (trimmed.includes('://')) {
        try {
            path = new URL(trimmed).pathname;
        } catch {
            return;
        }
    }
    if (path.startsWith('/f/')) {
        throw new Error('This is a file link. Use "1time read-file" for it.');
    }
}

export function parseReadableLink(link, host) {
    const answerLink = parseAnswerLink(link, host);
    if (answerLink) {
        return {origin: answerLink.origin};
    }
    assertNotFileLink(link);

    return {origin: parseSecretLink(link, host || ProtocolConstants.defaultHost).origin};
}

export async function revealSecret({host, link, fetchImpl, client, retryDelayMs = requestRetryDelayMs}) {
    const answerLink = parseAnswerLink(link, host);
    if (answerLink) {
        return readAnswer({answerLink, fetchImpl, client, retryDelayMs});
    }
    assertNotFileLink(link);

    const parsedLink = parseSecretLink(link, host || ProtocolConstants.defaultHost);
    const isShort = parsedLink.format === 'short';
    if (isShort && !isShortLinkInWindow(parsedLink.token)) {
        throw new Error('This message has already been read or has expired.');
    }
    const shortLink = isShort ? await deriveShortLink(parsedLink.token) : null;
    const data = await postJsonWithExplicitRetry({
        origin: parsedLink.origin,
        path: 'get',
        payload: {
            id: shortLink ? shortLink.id : parsedLink.id,
            hashedKey: shortLink ? shortLink.readToken : await hashSecretKey(parsedLink.randomKey),
        },
        fetchImpl,
        client,
    }, {tries: answerReadTries, retryDelayMs});

    if (data.status === 'wrong key') {
        throw new Error('This link requires a passphrase, which v0 does not support.');
    }

    if (data.status === 'no message') {
        throw new Error('This message has already been read or has expired.');
    }

    if (data.status !== 'ok' || typeof data.cryptedMessage !== 'string' || data.cryptedMessage.length === 0) {
        throw new Error('Failed to read secret link');
    }

    const secret = shortLink
        ? await decryptShortSecretMessage(data.cryptedMessage, parsedLink.token)
        : await decryptSecretMessage(data.cryptedMessage, parsedLink.randomKey);
    // Older backends omit viewsLeft; treat that as the consumed one-time case.
    return {secret, viewsLeft: typeof data.viewsLeft === 'number' ? data.viewsLeft : 0};
}

function parseRequestNote(note) {
    const trimmed = String(note ?? '').trim();
    if (trimmed.length > maxRequestNoteLength) {
        throw new Error(`Note is too long: maximum is ${maxRequestNoteLength} characters.`);
    }

    return trimmed;
}

export async function createSecretRequest({host, note, expiresInSeconds = defaultExpiresInSeconds, fetchImpl, client, now = Date.now()}) {
    const origin = normalizeOrigin(host || ProtocolConstants.defaultHost);
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > maxRequestExpiresInSeconds) {
        throw new Error('Invalid request duration: use 1 second to 7 days.');
    }
    const trimmedNote = parseRequestNote(note);

    for (let attempt = 0; attempt < requestCreateAttempts; attempt++) {
        const keys = await createRequestKeys(expiresInSeconds, now);
        const data = await postJsonWithExplicitRetry({
            origin,
            path: 'request',
            payload: {
                id: keys.id,
                readTokenHash: keys.readTokenHash,
                answerTokenHash: keys.answerTokenHash,
                duration: expiresInSeconds,
                expiry: keys.requestKey.slice(-2),
                ...(trimmedNote && {note: await encryptRequestNote(trimmedNote, keys.requestKey)}),
            },
            fetchImpl,
            client,
        }, {tries: 2, retryDelayMs: requestRetryDelayMs});

        if (data.status === 'ok') {
            return {
                origin,
                id: keys.id,
                requestKey: keys.requestKey,
                requesterKey: keys.requesterKey,
                readToken: keys.readToken,
                requestLink: buildRequestLink(origin, keys.requestKey),
                answerLink: `${origin}/v/#${answerPrefix}${keys.requestKey}${keys.requesterKey}${keys.id}`,
                expiresAt: now + expiresInSeconds * 1000,
            };
        }
        if (data.status === 'clock') {
            throw new Error('Your computer clock seems off. Fix it and try again.');
        }
        if (data.status !== 'exists') {
            break;
        }
    }

    throw new Error('Failed to create request');
}

export async function getRequestStatus({origin, id, fetchImpl, client, signal}) {
    const data = await postJson({origin, path: 'secretStatus', payload: {ids: [id]}, fetchImpl, client, signal});
    if (data.secrets?.[id] === true) {
        return 'answered';
    }
    if (!Array.isArray(data.pending) || data.pending.includes(id)) {
        return 'waiting';
    }

    return 'gone';
}

export async function cancelSecretRequest({origin, id, readToken, fetchImpl, client, signal}) {
    const data = await postJson({origin, path: 'request', payload: {id, cancel: readToken}, fetchImpl, client, signal});
    return data.status;
}

function codedError(code, message) {
    return Object.assign(new Error(message), {code});
}

const abortedError = () => codedError('ABORTED', 'Stopped waiting.');

export function abortableSleep(ms, signal) {
    return new Promise((resolveSleep) => {
        if (signal?.aborted) {
            resolveSleep();
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            resolveSleep();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolveSleep();
        }, ms);
        signal?.addEventListener('abort', onAbort, {once: true});
    });
}

function waitStepFor(elapsedMs) {
    if (elapsedMs < tenMinutesMs) {
        return waitStepMs;
    }

    return elapsedMs < oneHourMs ? waitStepAfterTenMinutesMs : waitStepAfterHourMs;
}

export async function waitForAnswer({request, fetchImpl, client, sleep = abortableSleep, now = Date.now, signal, onStatusError, retryDelayMs}) {
    const startedAt = now();

    for (;;) {
        if (signal?.aborted) {
            throw abortedError();
        }
        await sleep(waitStepFor(now() - startedAt), signal);
        if (signal?.aborted) {
            throw abortedError();
        }

        let status = null;
        try {
            status = await getRequestStatus({origin: request.origin, id: request.id, fetchImpl, client, signal});
        } catch (error) {
            if (signal?.aborted) {
                throw abortedError();
            }
            onStatusError?.(error);
        }

        if (status === 'answered') {
            try {
                const {secret} = await readAnswer({answerLink: request, fetchImpl, client, retryDelayMs});
                return {secret};
            } catch (error) {
                if (error.status === 429) {
                    if (now() >= request.expiresAt) {
                        throw codedError('REQUEST_EXPIRED', 'The request expired without an answer.');
                    }
                    continue;
                }
                throw codedError('ANSWER_UNREADABLE', `The answer arrived but could not be read (${error.message}). It cannot be recovered; ask for it again with a new request.`);
            }
        }
        if (status === 'gone') {
            throw codedError('REQUEST_GONE', 'The request expired or was cancelled before an answer arrived.');
        }
        if (now() >= request.expiresAt) {
            throw codedError('REQUEST_EXPIRED', 'The request expired without an answer.');
        }
    }
}

function parseSendArgs(args) {
    return parseArgs({
        args,
        allowPositionals: true,
        options: {
            help: {
                type: 'boolean',
                short: 'h',
            },
            host: {
                type: 'string',
            },
            'expires-in': {
                type: 'string',
            },
            views: {
                type: 'string',
            },
        },
    });
}

function parseSendFileArgs(args) {
    return parseArgs({
        args,
        allowPositionals: true,
        options: {
            help: {
                type: 'boolean',
                short: 'h',
            },
            host: {
                type: 'string',
            },
            'expires-in': {
                type: 'string',
            },
            views: {
                type: 'string',
            },
            passphrase: {
                type: 'string',
            },
        },
    });
}

function parseRequestArgs(args) {
    return parseArgs({
        args,
        allowPositionals: true,
        options: {
            help: {
                type: 'boolean',
                short: 'h',
            },
            host: {
                type: 'string',
            },
            note: {
                type: 'string',
            },
            'expires-in': {
                type: 'string',
            },
            wait: {
                type: 'boolean',
            },
        },
    });
}

function parseMcpArgs(args) {
    return parseArgs({
        args,
        allowPositionals: true,
        options: {
            help: {
                type: 'boolean',
                short: 'h',
            },
            host: {
                type: 'string',
            },
            'return-plaintext': {
                type: 'boolean',
            },
            'out-dir': {
                type: 'string',
            },
        },
    });
}

function parseReadArgs(args) {
    return parseArgs({
        args,
        allowPositionals: true,
        options: {
            help: {
                type: 'boolean',
                short: 'h',
            },
            host: {
                type: 'string',
            },
        },
    });
}

function parseReadFileArgs(args) {
    return parseArgs({
        args,
        allowPositionals: true,
        options: {
            help: {
                type: 'boolean',
                short: 'h',
            },
            host: {
                type: 'string',
            },
            out: {
                type: 'string',
            },
            passphrase: {
                type: 'string',
            },
        },
    });
}

// parseArgs throws on a missing option value or an unknown flag, so every
// command routes through here to report it instead of crashing with a stack.
function parseCommandArgs(parseArgsForCommand, args, stderr) {
    try {
        return parseArgsForCommand(args);
    } catch (error) {
        write(stderr, `${error.message}\n`);
        return null;
    }
}

export async function run(argv = process.argv.slice(2), io = {}) {
    const stdin = io.stdin || process.stdin;
    const stdout = io.stdout || process.stdout;
    const stderr = io.stderr || process.stderr;
    const env = io.env || process.env;
    const fetchImpl = io.fetchImpl || fetch;

    if (argv.length === 0) {
        write(stderr, getHelpText());
        return 1;
    }

    const [command, ...rest] = argv;

    if (command === '--help' || command === '-h') {
        write(stdout, getHelpText());
        return 0;
    }

    if (command === 'send') {
        const parsed = parseCommandArgs(parseSendArgs, rest, stderr);
        if (!parsed) {
            return 1;
        }
        const {values, positionals} = parsed;
        if (values.help) {
            write(stdout, getHelpText());
            return 0;
        }
        if (positionals.length > 1) {
            write(stderr, 'send accepts at most one positional secret argument.\n');
            return 1;
        }

        try {
            const expiresInSeconds = parseExpiresIn(values['expires-in']);
            const views = parseViews(values.views);
            const secret = await resolveSecret({
                stdin,
                env,
                values: {
                    ...values,
                    secret: positionals[0],
                },
                stderr,
            });
            const link = await createSecretLink({
                host: values.host,
                secret,
                expiresInSeconds,
                views,
                fetchImpl,
            });
            write(stdout, `${link}\n`);
            return 0;
        } catch (error) {
            write(stderr, `${error.message}\n`);
            return 1;
        }
    }

    if (command === 'send-file') {
        const parsed = parseCommandArgs(parseSendFileArgs, rest, stderr);
        if (!parsed) {
            return 1;
        }
        const {values, positionals} = parsed;
        if (values.help) {
            write(stdout, getHelpText());
            return 0;
        }
        if (positionals.length !== 1) {
            write(stderr, 'send-file requires exactly one file path argument.\n');
            return 1;
        }

        try {
            const expiresInSeconds = parseExpiresIn(values['expires-in']);
            const views = parseViews(values.views);
            const link = await createFileLink({
                host: values.host,
                filePath: positionals[0],
                passphrase: resolveOptionalPassphrase({env, values, stderr}),
                expiresInSeconds,
                views,
                fetchImpl,
                retryDelaysMs: io.retryDelaysMs,
            });
            write(stdout, `${link}\n`);
            return 0;
        } catch (error) {
            write(stderr, `${error.message}\n`);
            return 1;
        }
    }

    if (command === 'read') {
        const parsed = parseCommandArgs(parseReadArgs, rest, stderr);
        if (!parsed) {
            return 1;
        }
        const {values, positionals} = parsed;
        if (values.help) {
            write(stdout, getHelpText());
            return 0;
        }
        if (positionals.length !== 1) {
            write(stderr, 'read requires exactly one link argument.\n');
            return 1;
        }

        try {
            const {secret, viewsLeft} = await revealSecret({
                host: values.host,
                link: positionals[0],
                fetchImpl,
                retryDelayMs: io.retryDelayMs,
            });
            write(stdout, `${secret}\n`);
            write(stderr, formatViewsLeft(viewsLeft, 'view'));
            return 0;
        } catch (error) {
            write(stderr, `${error.message}\n`);
            return 1;
        }
    }

    if (command === 'request') {
        const parsed = parseCommandArgs(parseRequestArgs, rest, stderr);
        if (!parsed) {
            return 1;
        }
        const {values, positionals} = parsed;
        if (values.help) {
            write(stdout, getHelpText());
            return 0;
        }
        if (positionals.length > 0) {
            write(stderr, 'request takes no positional arguments.\n');
            return 1;
        }

        let request;
        try {
            const expiresInSeconds = parseExpiresIn(values['expires-in'], maxRequestExpiresInSeconds, '7d');
            request = await createSecretRequest({
                host: values.host,
                note: values.note,
                expiresInSeconds,
                fetchImpl,
                now: io.now?.(),
            });
        } catch (error) {
            write(stderr, `${error.message}\n`);
            return 1;
        }

        if (!values.wait) {
            write(stderr, 'Request link — send it to the person who has the secret:\n');
            write(stdout, `${request.requestLink}\n`);
            write(stderr, 'Private answer link — keep it to yourself; "1time read <this link>" reads the answer once:\n');
            write(stdout, `${request.answerLink}\n`);
            return 0;
        }

        write(stderr, `Request link — send it to the person who has the secret:\n${request.requestLink}\n`);
        write(stderr, `Waiting for the answer (until ${new Date(request.expiresAt).toISOString()}). Press Ctrl-C to cancel.\n`);
        try {
            const {secret} = await waitForAnswer({
                request,
                fetchImpl,
                sleep: io.sleep,
                now: io.now,
                signal: io.signal,
                retryDelayMs: io.retryDelayMs,
            });
            write(stdout, `${secret}\n`);
            return 0;
        } catch (error) {
            if (error.code !== 'ABORTED') {
                write(stderr, `${error.message}\n`);
                return 1;
            }
        }

        let cancelStatus;
        try {
            cancelStatus = await cancelSecretRequest({
                origin: request.origin,
                id: request.id,
                readToken: request.readToken,
                fetchImpl,
                signal: AbortSignal.timeout(cancelTimeoutMs),
            });
        } catch {
            cancelStatus = null;
        }
        write(stderr, cancelStatus === 'ok' ? 'Cancelled. The request link no longer works.\n' : 'Stopped waiting.\n');
        return 130;
    }

    if (command === 'mcp') {
        const parsed = parseCommandArgs(parseMcpArgs, rest, stderr);
        if (!parsed) {
            return 1;
        }
        const {values, positionals} = parsed;
        if (values.help) {
            write(stdout, getHelpText());
            return 0;
        }
        if (positionals.length > 0) {
            write(stderr, 'mcp takes no positional arguments.\n');
            return 1;
        }

        let origin;
        try {
            origin = normalizeOrigin(values.host || ProtocolConstants.defaultHost);
        } catch (error) {
            write(stderr, `${error.message}\n`);
            return 1;
        }

        const {runMcpServer} = await import('./mcp.mjs');
        await runMcpServer({
            stdin,
            stdout,
            stderr,
            host: origin,
            returnPlaintext: Boolean(values['return-plaintext']),
            outDir: values['out-dir'],
            fetchImpl,
            sleep: io.sleep,
            now: io.now,
            retryDelayMs: io.retryDelayMs,
        });
        return 0;
    }

    if (command === 'read-file') {
        const parsed = parseCommandArgs(parseReadFileArgs, rest, stderr);
        if (!parsed) {
            return 1;
        }
        const {values, positionals} = parsed;
        if (values.help) {
            write(stdout, getHelpText());
            return 0;
        }
        if (positionals.length !== 1) {
            write(stderr, 'read-file requires exactly one link argument.\n');
            return 1;
        }

        try {
            const {outputPath, viewsLeft} = await readFileLink({
                host: values.host,
                link: positionals[0],
                passphrase: resolveOptionalPassphrase({env, values, stderr}),
                outPath: values.out,
                cwd: io.cwd || process.cwd(),
                fetchImpl,
            });
            write(stdout, `${outputPath}\n`);
            write(stderr, formatViewsLeft(viewsLeft, 'download'));
            return 0;
        } catch (error) {
            write(stderr, `${error.message}\n`);
            return 1;
        }
    }

    write(stderr, `Unknown command: ${command}\n`);
    write(stderr, getHelpText());
    return 1;
}
