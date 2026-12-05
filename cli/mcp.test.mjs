import {mkdtemp, readdir, readFile, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough, Readable} from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';

import {createSecretRequest, run} from './lib.mjs';
import {createMcpServer, runMcpServer} from './mcp.mjs';
import {ProtocolConstants, encryptSecretMessage, getRandomString, hashReadToken} from './protocol.mjs';
import {deriveRequestAuth, encryptRequestAnswer, parseRequestLink} from './requestProtocol.mjs';

const host = 'https://1time.example';
const modernMeta = {_meta: {'io.modelcontextprotocol/protocolVersion': '2026-07-28'}};
const isWindows = process.platform === 'win32';

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}});
}

function createClock() {
    const clock = {value: 1_800_000_000_000, sleeps: []};
    clock.now = () => clock.value;
    clock.sleep = async (ms) => {
        clock.sleeps.push(ms);
        clock.value += ms;
    };
    return clock;
}

function createFakeServer({clock = createClock(), statusFaults = [], failGet = false} = {}) {
    const state = {created: null, cryptedMessage: null, consumed: false, gone: false, faults: [...statusFaults], failGet};
    const calls = [];
    return {
        state,
        calls,
        paths: (path) => calls.filter((call) => call.path === path),
        answer: async (requestLink, text) => {
            const {requestKey} = parseRequestLink(requestLink);
            const {id, answerToken} = await deriveRequestAuth(requestKey);
            assert.equal(id, state.created.id);
            assert.equal(state.created.answerTokenHash, await hashReadToken(answerToken));
            state.cryptedMessage = await encryptRequestAnswer(text, requestKey);
        },
        fetchImpl: async (url, options) => {
            const path = new URL(url).pathname;
            const body = JSON.parse(options.body);
            calls.push({url, path, body, headers: options.headers, at: clock.now()});
            if (path === '/api/saveSecret') {
                return jsonResponse({status: 'ok', newId: 'serverSecretId1234567ab'});
            }
            if (path === '/api/request') {
                state.created = body;
                return jsonResponse({status: 'ok', newId: body.id});
            }
            if (path === '/api/secretStatus') {
                const fault = state.faults.shift();
                if (fault === 'throw') {
                    throw new Error('network down');
                }
                const [id] = body.ids;
                if (state.cryptedMessage && !state.consumed) {
                    return jsonResponse({status: 'ok', secrets: {[id]: true}, pending: []});
                }
                return jsonResponse({status: 'ok', secrets: {}, pending: state.gone ? [] : [id]});
            }
            if (path === '/api/get') {
                if (state.failGet) {
                    return new Response('', {status: 503});
                }
                if (state.consumed || !state.cryptedMessage) {
                    return jsonResponse({status: 'no message'});
                }
                state.consumed = true;
                return jsonResponse({status: 'ok', cryptedMessage: state.cryptedMessage});
            }
            throw new Error(`unexpected path ${path}`);
        },
    };
}

async function createHarness({serverOptions = {}, fake} = {}) {
    const clock = fake ? undefined : createClock();
    const backend = fake ?? createFakeServer({clock});
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    const mcp = createMcpServer({
        host,
        outDir,
        fetchImpl: backend.fetchImpl,
        sleep: clock?.sleep,
        now: clock?.now,
        retryDelayMs: 0,
        ...serverOptions,
    });
    let nextId = 1;
    const call = async (method, params, signal) => mcp.handleMessage({jsonrpc: '2.0', id: nextId++, method, params}, {signal});
    const tool = async (name, args, signal) => {
        const response = await call('tools/call', {name, arguments: args}, signal);
        return response.result;
    };
    return {mcp, backend, clock, outDir, call, tool};
}

const resultText = (result) => result.content[0].text;

test('legacy initialize echoes a supported version and falls back otherwise', async () => {
    const {call} = await createHarness();
    const supported = await call('initialize', {protocolVersion: '2025-06-18'});
    assert.equal(supported.result.protocolVersion, '2025-06-18');
    assert.deepEqual(supported.result.capabilities, {tools: {}});
    assert.equal(supported.result.serverInfo.name, '1time');
    assert.equal(typeof supported.result.instructions, 'string');
    assert.equal('resultType' in supported.result, false);

    const unknown = await call('initialize', {protocolVersion: '1999-01-01'});
    assert.equal(unknown.result.protocolVersion, '2025-11-25');
});

test('legacy ping, notifications and tools/list carry no modern fields', async () => {
    const {call, mcp} = await createHarness();
    assert.deepEqual((await call('ping')).result, {});
    assert.equal(await mcp.handleMessage({jsonrpc: '2.0', method: 'notifications/initialized'}), null);

    const list = (await call('tools/list')).result;
    assert.deepEqual(list.tools.map((tool) => tool.name), ['send_secret', 'request_secret', 'collect_answer', 'read_secret']);
    for (const field of ['resultType', 'ttlMs', 'cacheScope', '_meta']) {
        assert.equal(field in list, false);
    }
    for (const tool of list.tools) {
        assert.equal(tool.inputSchema.type, 'object');
        assert.equal(tool.inputSchema.additionalProperties, false);
        assert.ok(tool.title && tool.description && tool.annotations);
    }
});

test('modern requests get resultType, ttl and serverInfo', async () => {
    const {call} = await createHarness();
    const serverInfo = {'io.modelcontextprotocol/serverInfo': {name: '1time', version: JSON.parse(await readFile(new URL('./package.json', import.meta.url))).version}};

    const discover = (await call('server/discover', modernMeta)).result;
    assert.equal(discover.resultType, 'complete');
    assert.deepEqual(discover.supportedVersions, ['2026-07-28']);
    assert.deepEqual(discover.capabilities, {tools: {}});
    assert.equal(discover.ttlMs, 3600000);
    assert.equal(discover.cacheScope, 'public');
    assert.deepEqual(discover._meta, serverInfo);

    const list = (await call('tools/list', modernMeta)).result;
    assert.equal(list.resultType, 'complete');
    assert.equal(list.ttlMs, 3600000);
    assert.equal(list.cacheScope, 'public');
    assert.deepEqual(list._meta, serverInfo);

    const called = (await call('tools/call', {...modernMeta, name: 'send_secret', arguments: {secret: 'x'}})).result;
    assert.equal(called.resultType, 'complete');
    assert.equal(called.isError, false);
    assert.deepEqual(called._meta, serverInfo);
    assert.equal('ttlMs' in called, false);
});

test('modern version problems and discover without a version are errors', async () => {
    const {call} = await createHarness();
    const wrong = await call('tools/list', {_meta: {'io.modelcontextprotocol/protocolVersion': '2030-01-01'}});
    assert.equal(wrong.error.code, -32022);
    assert.deepEqual(wrong.error.data, {supported: ['2026-07-28'], requested: '2030-01-01'});

    assert.equal((await call('server/discover')).error.code, -32602);
});

test('protocol errors use the JSON-RPC codes', async () => {
    const {call, mcp} = await createHarness();
    assert.equal((await mcp.handleMessage([{jsonrpc: '2.0', id: 1, method: 'ping'}])).error.code, -32600);
    assert.equal((await mcp.handleMessage('text')).error.code, -32600);
    assert.equal((await mcp.handleMessage({jsonrpc: '2.0', id: 3, result: {}})), null);
    assert.equal((await call('resources/list')).error.code, -32601);
    assert.equal((await call('initialize', modernMeta)).error.code, -32601);

    const unknownTool = await call('tools/call', {name: 'nope'});
    assert.equal(unknownTool.error.code, -32602);
    assert.equal(unknownTool.error.message, 'Unknown tool: nope');
    assert.equal((await call('tools/call', {name: 'send_secret', arguments: 'x'})).error.code, -32602);
    assert.equal((await call('tools/call', {name: 'send_secret', arguments: null})).error.code, -32602);
    assert.equal((await mcp.handleMessage({jsonrpc: '2.0', id: 1.5, method: 'ping'})).error.code, -32600);
});

function startServer(options) {
    const stdin = new PassThrough();
    const outputs = [];
    const errors = [];
    const stdout = {write: (chunk) => outputs.push(String(chunk))};
    const stderr = {write: (chunk) => errors.push(String(chunk))};
    const done = runMcpServer({stdin, stdout, stderr, host, retryDelayMs: 0, ...options});
    const parsed = () => outputs.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const waitFor = async (id) => {
        for (let attempt = 0; attempt < 400; attempt++) {
            const found = parsed().find((message) => message.id === id);
            if (found) {
                return found;
            }
            await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`no response for ${id}`);
    };
    const send = (message) => stdin.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
    return {stdin, outputs, errors, parsed, waitFor, send, done};
}

test('runMcpServer writes single-line JSON, answers parse errors and ignores notifications', async () => {
    const backend = createFakeServer();
    const server = startServer({fetchImpl: backend.fetchImpl});
    server.send('not json');
    server.send('[1,2]');
    server.send({jsonrpc: '2.0', method: 'notifications/initialized'});
    server.send({jsonrpc: '2.0', id: 'a', method: 'ping'});
    await server.waitFor('a');
    server.stdin.end();
    await server.done;

    const rawLines = server.outputs.join('').split('\n');
    assert.equal(rawLines.at(-1), '');
    const lines = rawLines.filter(Boolean);
    assert.equal(lines.length, 3);
    for (const line of lines) {
        assert.doesNotThrow(() => JSON.parse(line));
    }
    const messages = server.parsed();
    assert.ok(messages.some((message) => message.id === null && message.error.code === -32700));
    assert.ok(messages.some((message) => message.id === null && message.error.code === -32600));
    assert.deepEqual(messages.find((message) => message.id === 'a').result, {});
    assert.deepEqual(server.errors, []);
});

test('send_secret returns the link and identifies the MCP client', async () => {
    const {tool, backend} = await createHarness();
    const result = await tool('send_secret', {secret: 'hunter2', expires_in: '2d', views: 3});

    assert.equal(result.isError, false);
    const [link, detail] = resultText(result).split('\n');
    assert.match(link, /^https:\/\/1time\.example\/v\/#/);
    assert.equal(detail, 'Opens 3 times; expires in 2d.');
    const [call] = backend.calls;
    assert.equal(new URL(call.url).searchParams.get('src'), 'mcp');
    assert.match(call.headers['User-Agent'], /^1time-mcp\/\d/);
    assert.equal(call.body.views, 3);
    assert.equal(call.body.duration, 2 * 86400);
});

test('send_secret rejects bad arguments before any fetch', async () => {
    const {tool, backend} = await createHarness();
    const bad = [
        {secret: 'x', views: 0},
        {secret: 'x', views: 11},
        {secret: 'x', views: 1.5},
        {secret: 'x', views: '2'},
        {secret: 'x', expires_in: '31d'},
        {secret: 'x', expires_in: 'soon'},
        {secret: ''},
        {},
        {secret: 'x', extra: true},
        {secret: 5},
    ];
    for (const args of bad) {
        const result = await tool('send_secret', args);
        assert.equal(result.isError, true, JSON.stringify(args));
    }
    assert.equal(backend.calls.length, 0);
});

async function openRequest(harness, args = {}) {
    const result = await harness.tool('request_secret', args);
    assert.equal(result.isError, false, resultText(result));
    const lines = resultText(result).split('\n');
    return {
        text: resultText(result),
        requestLink: lines[0].split(': ').slice(1).join(': '),
        requestId: lines[1].replace('request_id: ', ''),
        expires: lines[2],
    };
}

test('request flow in file mode saves the answer to an owner-only file', async () => {
    const harness = await createHarness();
    const {tool, backend, clock, outDir} = harness;
    const request = await openRequest(harness, {note: 'Stripe key'});

    assert.equal(request.text.includes('/v/#r.'), false);
    assert.match(request.requestLink, /^https:\/\/1time\.example\/r\/#/);
    assert.equal(request.requestId.length, 23);
    assert.match(request.expires, /^Expires: \d{4}-\d\d-\d\dT/);
    assert.ok(request.text.endsWith('if the server restarts, the answer cannot be collected.'));
    assert.equal(backend.state.created.note.length > 0, true);

    clock.value += 10000;
    const waiting = await tool('collect_answer', {request_id: request.requestId});
    assert.equal(waiting.isError, false);
    assert.match(resultText(waiting), /^No answer yet\. The request expires \d{4}.*Call collect_answer again to keep waiting\.$/);
    assert.equal(clock.sleeps[0], 20000);

    await backend.answer(request.requestLink, 'the secret value');
    const answered = await tool('collect_answer', {request_id: request.requestId});
    assert.equal(answered.isError, false);
    const text = resultText(answered);
    assert.equal(text.includes('the secret value'), false);
    const path = /^Secret saved to (.+) \(owner-only file\)\. It was not shown to the model\./.exec(text)[1];
    assert.equal(await readFile(path, 'utf8'), 'the secret value');
    assert.ok(path.startsWith(outDir));
    if (!isWindows) {
        assert.equal((await stat(path)).mode & 0o777, 0o600);
        assert.equal((await stat(outDir)).mode & 0o777, 0o700);
    }
    const [getCall] = backend.paths('/api/get');
    assert.equal(new URL(getCall.url).searchParams.get('r'), '1');

    const again = await tool('collect_answer', {request_id: request.requestId});
    assert.equal(again.isError, true);
    assert.equal(resultText(again), 'Unknown request_id. Requests are kept only while this server process runs.');
});

test('request flow with returnPlaintext returns the secret and writes no file', async () => {
    const harness = await createHarness({serverOptions: {returnPlaintext: true}});
    const request = await openRequest(harness);
    await harness.backend.answer(request.requestLink, 'plain secret');
    const result = await harness.tool('collect_answer', {request_id: request.requestId});

    assert.equal(result.isError, false);
    assert.equal(resultText(result), 'plain secret');
    await assert.rejects(readdir(harness.outDir), {code: 'ENOENT'});
});

test('tool descriptions state the delivery mode', async () => {
    const fileMode = await createHarness();
    const plaintextMode = await createHarness({serverOptions: {returnPlaintext: true}});
    const describe = async (harness, name) => (await harness.call('tools/list')).result.tools.find((tool) => tool.name === name).description;

    for (const name of ['collect_answer', 'read_secret']) {
        assert.match(await describe(fileMode, name), /file path/);
        assert.match(await describe(plaintextMode, name), /returns the secret text to the model/);
    }
    assert.match(await describe(fileMode, 'read_secret'), /consumed by reading/);
    assert.match(await describe(fileMode, 'send_secret'), /passes through the model/);
});

test('an overlapping collect_answer returns at once and status calls stay 30 seconds apart', async () => {
    let harness;
    let release;
    let sleepCalls = 0;
    harness = await createHarness({serverOptions: {sleep: (ms) => new Promise((resolve) => {
        sleepCalls++;
        release = () => {
            harness.clock.value += ms;
            resolve();
        };
    })}});
    const request = await openRequest(harness);
    const args = {request_id: request.requestId};

    const first = harness.tool('collect_answer', args);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await harness.tool('collect_answer', args);
    assert.equal(second.isError, true);
    assert.equal(resultText(second), 'Another collect_answer call for this request is already waiting. Use its result.');
    assert.equal(sleepCalls, 1);
    assert.equal(harness.backend.paths('/api/secretStatus').length, 0);

    release();
    assert.equal((await first).isError, false);
    const firstAt = harness.backend.paths('/api/secretStatus')[0].at;

    const third = harness.tool('collect_answer', args);
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    assert.equal((await third).isError, false);
    const times = harness.backend.paths('/api/secretStatus').map((call) => call.at);
    assert.equal(times.length, 2);
    assert.ok(times[1] - firstAt >= 30000);
});

test('collect_answer reports gone, expired, failed and unknown requests', async () => {
    const gone = await createHarness();
    const goneRequest = await openRequest(gone);
    gone.backend.state.gone = true;
    const goneResult = await gone.tool('collect_answer', {request_id: goneRequest.requestId});
    assert.equal(goneResult.isError, true);
    assert.equal(resultText(goneResult), 'The request expired or was cancelled before an answer arrived.');
    assert.equal(resultText(await gone.tool('collect_answer', {request_id: goneRequest.requestId})).startsWith('Unknown request_id'), true);

    const expiring = await createHarness();
    const expiringRequest = await openRequest(expiring, {expires_in: '1h'});
    let last;
    for (let attempt = 0; attempt < 200; attempt++) {
        last = await expiring.tool('collect_answer', {request_id: expiringRequest.requestId});
        if (last.isError) {
            break;
        }
    }
    assert.equal(resultText(last), 'The request expired without an answer.');
    assert.equal(resultText(await expiring.tool('collect_answer', {request_id: expiringRequest.requestId})).startsWith('Unknown request_id'), true);

    const flaky = await createHarness({fake: createFakeServer({statusFaults: ['throw']})});
    const flakyClock = createClock();
    flaky.mcp = createMcpServer({host, fetchImpl: flaky.backend.fetchImpl, sleep: flakyClock.sleep, now: flakyClock.now, outDir: flaky.outDir});
    const flakyRequest = await (async () => {
        const response = await flaky.mcp.handleMessage({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'request_secret', arguments: {}}});
        const lines = resultText(response.result).split('\n');
        return {requestLink: lines[0].split(': ').slice(1).join(': '), requestId: lines[1].replace('request_id: ', '')};
    })();
    const collect = async () => (await flaky.mcp.handleMessage({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: flakyRequest.requestId}}})).result;
    const failed = await collect();
    assert.equal(failed.isError, true);
    assert.equal(resultText(failed), 'Could not check the request (network down). Call collect_answer again.');
    assert.equal(resultText(await collect()).startsWith('No answer yet'), true);

    assert.equal(resultText(await gone.tool('collect_answer', {request_id: 'missing'})), 'Unknown request_id. Requests are kept only while this server process runs.');
    assert.equal((await gone.tool('collect_answer', {})).isError, true);
});

test('collect_answer keeps the request and leaves no empty file when the read fails', async () => {
    const harness = await createHarness();
    const request = await openRequest(harness);
    await harness.backend.answer(request.requestLink, 'still there');
    harness.backend.state.failGet = true;

    const failed = await harness.tool('collect_answer', {request_id: request.requestId});
    assert.equal(failed.isError, true);
    assert.equal(resultText(failed), 'The answer is there but reading it failed (Request failed with status 503). Call collect_answer again.');
    assert.deepEqual(await readdir(harness.outDir), []);

    harness.backend.state.failGet = false;
    const retried = await harness.tool('collect_answer', {request_id: request.requestId});
    assert.equal(retried.isError, false);
    const [file] = await readdir(harness.outDir);
    assert.equal(await readFile(join(harness.outDir, file), 'utf8'), 'still there');
});

test('collect_answer deletes the request when the answer is gone for good', async () => {
    const backend = createFakeServer();
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    const clock = createClock();
    const mcp = createMcpServer({
        host,
        outDir,
        sleep: clock.sleep,
        now: clock.now,
        fetchImpl: async (url, options) => (new URL(url).pathname === '/api/get' ? jsonResponse({status: 'no message'}) : backend.fetchImpl(url, options)),
    });
    const call = async (name, args) => (await mcp.handleMessage({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})).result;
    const lines = resultText(await call('request_secret', {})).split('\n');
    const id = lines[1].replace('request_id: ', '');
    await backend.answer(lines[0].split(': ').slice(1).join(': '), 'x');

    const result = await call('collect_answer', {request_id: id});
    assert.equal(result.isError, true);
    assert.match(resultText(result), /^No answer to read/);
    assert.equal(resultText(await call('collect_answer', {request_id: id})).startsWith('Unknown request_id'), true);
    assert.deepEqual(await readdir(outDir), []);
});

test('the twenty-first open request is refused', async () => {
    const harness = await createHarness();
    for (let index = 0; index < 20; index++) {
        await openRequest(harness);
    }
    const refused = await harness.tool('request_secret', {});
    assert.equal(refused.isError, true);
    assert.equal(resultText(refused), 'Too many open requests. Collect or wait for the existing ones.');
    assert.equal(harness.backend.paths('/api/request').length, 20);
});

test('request_secret validates note and duration', async () => {
    const harness = await createHarness();
    assert.equal((await harness.tool('request_secret', {note: 'a'.repeat(81)})).isError, true);
    assert.equal((await harness.tool('request_secret', {expires_in: '8d'})).isError, true);
    assert.equal((await harness.tool('request_secret', {note: 5})).isError, true);
    assert.equal(harness.backend.calls.length, 0);
});

async function createOrdinaryLink() {
    const key = getRandomString(ProtocolConstants.randomKeyLen);
    const {encryptedMessage} = await encryptSecretMessage('ordinary text', key);
    return {link: `${host}/v/#${key}${getRandomString(ProtocolConstants.storageIdLen)}`, encryptedMessage};
}

test('read_secret saves an ordinary one-time link to a file', async () => {
    const {link, encryptedMessage} = await createOrdinaryLink();
    const calls = [];
    const harness = await createHarness({serverOptions: {fetchImpl: async (url, options) => {
        calls.push({url, headers: options.headers});
        return jsonResponse({status: 'ok', cryptedMessage: encryptedMessage, viewsLeft: 2});
    }}});
    const result = await harness.tool('read_secret', {link});

    assert.equal(result.isError, false);
    const [first, second] = resultText(result).split('\n');
    const path = /^Secret saved to (.+) \(owner-only file\)/.exec(first)[1];
    assert.equal(await readFile(path, 'utf8'), 'ordinary text');
    assert.equal(second, 'This link has 2 views remaining.');
    assert.equal(resultText(result).includes('ordinary text'), false);
    assert.equal(new URL(calls[0].url).searchParams.get('src'), 'mcp');
    assert.match(calls[0].headers['User-Agent'], /^1time-mcp\//);
});

test('read_secret reads a private answer link', async () => {
    const backend = createFakeServer();
    const request = await createSecretRequest({host, fetchImpl: backend.fetchImpl});
    await backend.answer(request.requestLink, 'from the answer');
    const harness = await createHarness({fake: backend, serverOptions: {sleep: undefined, now: undefined}});
    const result = await harness.tool('read_secret', {link: request.answerLink});

    assert.equal(result.isError, false);
    const path = /^Secret saved to (.+) \(owner-only file\)/.exec(resultText(result))[1];
    assert.equal(await readFile(path, 'utf8'), 'from the answer');
    const [getCall] = backend.paths('/api/get');
    assert.equal(new URL(getCall.url).searchParams.get('r'), '1');
    assert.equal(new URL(getCall.url).searchParams.get('src'), 'mcp');
});

test('read_secret refuses foreign origins without any fetch', async () => {
    const {link} = await createOrdinaryLink();
    const harness = await createHarness();
    const foreign = link.replace('1time.example', 'evil.example');
    const foreignAnswer = `https://evil.example/v/#r.${'a'.repeat(65)}`;

    for (const candidate of [foreign, foreignAnswer]) {
        const result = await harness.tool('read_secret', {link: candidate});
        assert.equal(result.isError, true);
        assert.equal(resultText(result), `This server reads links from ${host} only.`);
    }
    assert.equal(harness.backend.calls.length, 0);
});

test('read_secret leaves no file when there is nothing to read', async () => {
    const {link} = await createOrdinaryLink();
    const harness = await createHarness({serverOptions: {fetchImpl: async () => jsonResponse({status: 'no message'})}});
    const result = await harness.tool('read_secret', {link});

    assert.equal(result.isError, true);
    assert.equal(resultText(result), 'This message has already been read or has expired.');
    assert.deepEqual(await readdir(harness.outDir), []);
});

test('read_secret stops before reading when the file cannot be created', async () => {
    const {link} = await createOrdinaryLink();
    const base = await mkdtemp(join(tmpdir(), '1time-test-'));
    const blocker = join(base, 'file');
    await writeFile(blocker, 'x');
    let calls = 0;
    const harness = await createHarness({serverOptions: {
        outDir: join(blocker, 'sub'),
        fetchImpl: async () => {
            calls++;
            return jsonResponse({status: 'no message'});
        },
    }});
    const result = await harness.tool('read_secret', {link});

    assert.equal(result.isError, true);
    assert.match(resultText(result), /^Could not create a file for the secret \(.+\)\. Nothing was read\.$/);
    assert.equal(calls, 0);
});

test('read_secret in plaintext mode returns the text', async () => {
    const {link, encryptedMessage} = await createOrdinaryLink();
    const harness = await createHarness({serverOptions: {
        returnPlaintext: true,
        fetchImpl: async () => jsonResponse({status: 'ok', cryptedMessage: encryptedMessage, viewsLeft: 0}),
    }});
    const result = await harness.tool('read_secret', {link});
    assert.equal(resultText(result), 'ordinary text');
});

test('notifications/cancelled drops the response and keeps the request collectable', async () => {
    const backend = createFakeServer();
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    let sleepCalls = 0;
    let sleepStarted;
    const started = new Promise((resolve) => {
        sleepStarted = resolve;
    });
    const sleep = (ms, signal) => new Promise((resolve) => {
        if (++sleepCalls === 1) {
            signal.addEventListener('abort', resolve, {once: true});
            sleepStarted();
            return;
        }
        resolve();
    });
    const server = startServer({fetchImpl: backend.fetchImpl, outDir, sleep});
    server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'request_secret', arguments: {}}});
    const created = await server.waitFor(1);
    const lines = created.result.content[0].text.split('\n');
    const requestLink = lines[0].split(': ').slice(1).join(': ');
    const requestId = lines[1].replace('request_id: ', '');

    server.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: requestId}}});
    await started;
    server.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 2}});
    server.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 999}});
    await backend.answer(requestLink, 'after cancel');
    server.send({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: requestId}}});
    const collected = await server.waitFor(3);

    assert.equal(collected.result.isError, false);
    assert.equal(server.parsed().some((message) => message.id === 2), false);
    assert.equal(backend.paths('/api/secretStatus').length, 1);
    server.stdin.end();
    await server.done;
});

test('ending stdin during a call resolves promptly and sends no answer', async () => {
    const backend = createFakeServer();
    const sleep = (ms, signal) => new Promise((resolve) => signal.addEventListener('abort', resolve, {once: true}));
    const server = startServer({fetchImpl: backend.fetchImpl, sleep, outDir: join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out')});
    server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'request_secret', arguments: {}}});
    const created = await server.waitFor(1);
    const requestId = created.result.content[0].text.split('\n')[1].replace('request_id: ', '');
    server.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: requestId}}});
    await new Promise((resolve) => setTimeout(resolve, 20));
    server.stdin.end();

    const outcome = await Promise.race([server.done.then(() => 'done'), new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000))]);
    assert.equal(outcome, 'done');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.parsed().some((message) => message.id === 2), false);
});

test('the request flow never exposes the secret, the keys or the answer link on stdout or stderr', async () => {
    const backend = createFakeServer();
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    const clock = createClock();
    const server = startServer({fetchImpl: backend.fetchImpl, outDir, sleep: clock.sleep, now: clock.now});
    const secret = 'super-secret-value-123';
    const call = async (id, name, args) => {
        server.send({jsonrpc: '2.0', id, method: 'tools/call', params: {name, arguments: args}});
        return server.waitFor(id);
    };

    const created = await call(1, 'request_secret', {note: 'key'});
    const lines = created.result.content[0].text.split('\n');
    const requestLink = lines[0].split(': ').slice(1).join(': ');
    const requestId = lines[1].replace('request_id: ', '');
    await call(2, 'collect_answer', {request_id: requestId});
    await backend.answer(requestLink, secret);
    await call(3, 'collect_answer', {request_id: requestId});
    await call(4, 'collect_answer', {request_id: requestId});
    await call(5, 'read_secret', {link: `${host}/v/#r.${'a'.repeat(65)}`});
    server.stdin.end();
    await server.done;

    const {requestKey} = parseRequestLink(requestLink);
    const everything = `${server.outputs.join('')}${server.errors.join('')}`;
    assert.ok(everything.includes(requestLink));
    for (const forbidden of [secret, '/v/#r.', `r.${requestKey}`]) {
        assert.equal(everything.includes(forbidden), false, forbidden);
    }
    const [getCall] = backend.paths('/api/get');
    assert.equal(everything.includes(getCall.body.hashedKey), false);
});

test('run mcp rejects an invalid host and exits 0 when stdin ends', async () => {
    const stderr = [];
    const stdout = [];
    const bad = await run(['mcp', '--host', 'http://example.com'], {
        stdin: Readable.from([]),
        stdout: {write: (chunk) => stdout.push(chunk)},
        stderr: {write: (chunk) => stderr.push(chunk)},
    });
    assert.equal(bad, 1);
    assert.ok(stderr.join('').length > 0);
    assert.deepEqual(stdout, []);

    const ok = await run(['mcp'], {
        stdin: Readable.from([]),
        stdout: {write: (chunk) => stdout.push(chunk)},
        stderr: {write: (chunk) => stderr.push(chunk)},
    });
    assert.equal(ok, 0);
    assert.deepEqual(stdout, []);
});

test('expired requests are dropped so new ones fit under the limit', async () => {
    const harness = await createHarness();
    const first = await openRequest(harness, {expires_in: '1h'});
    for (let index = 1; index < 20; index++) {
        await openRequest(harness, {expires_in: '1h'});
    }
    assert.equal((await harness.tool('request_secret', {})).isError, true);

    harness.clock.value += 3600 * 1000;
    const created = await harness.tool('request_secret', {});
    assert.equal(created.isError, false);
    const old = await harness.tool('collect_answer', {request_id: first.requestId});
    assert.equal(resultText(old), 'Unknown request_id. Requests are kept only while this server process runs.');
});

test('a deleted default temp directory is recreated for the next secret', async () => {
    const {link, encryptedMessage} = await createOrdinaryLink();
    const harness = await createHarness({serverOptions: {
        outDir: undefined,
        fetchImpl: async () => jsonResponse({status: 'ok', cryptedMessage: encryptedMessage, viewsLeft: 0}),
    }});
    const pathOf = (result) => /^Secret saved to (.+) \(owner-only file\)/.exec(resultText(result))[1];

    const first = pathOf(await harness.tool('read_secret', {link}));
    await rm(join(first, '..'), {recursive: true, force: true});
    const second = await harness.tool('read_secret', {link});

    assert.equal(second.isError, false);
    assert.equal(await readFile(pathOf(second), 'utf8'), 'ordinary text');
    await rm(join(pathOf(second), '..'), {recursive: true, force: true});
});

test('an argument named like an object property is unknown', async () => {
    const harness = await createHarness();
    const result = await harness.tool('send_secret', {secret: 'x', constructor: 'y'});

    assert.equal(result.isError, true);
    assert.equal(resultText(result), 'Unknown argument: constructor.');
    assert.equal(harness.backend.calls.length, 0);
});

test('instructions follow the delivery mode', async () => {
    const fileMode = await createHarness();
    const plaintextMode = await createHarness({serverOptions: {returnPlaintext: true}});

    assert.match((await fileMode.call('initialize', {})).result.instructions, /saved to a local owner-only file/);
    const text = (await plaintextMode.call('initialize', {})).result.instructions;
    assert.ok(text.endsWith('Received secrets are returned to the model as text (the server was started with --return-plaintext).'));
    assert.equal(text.includes('owner-only'), false);
});

test('a cancelled collect_answer does not leave the request busy', async () => {
    const backend = createFakeServer();
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    let sleepCalls = 0;
    let sleepStarted;
    const started = new Promise((resolve) => {
        sleepStarted = resolve;
    });
    const sleep = (ms, signal) => new Promise((resolve) => {
        if (++sleepCalls === 1) {
            signal.addEventListener('abort', resolve, {once: true});
            sleepStarted();
            return;
        }
        resolve();
    });
    const server = startServer({fetchImpl: backend.fetchImpl, outDir, sleep});
    server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'request_secret', arguments: {}}});
    const requestId = (await server.waitFor(1)).result.content[0].text.split('\n')[1].replace('request_id: ', '');

    server.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: requestId}}});
    await started;
    server.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 2}});
    await new Promise((resolve) => setTimeout(resolve, 20));
    server.send({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: requestId}}});
    const next = await server.waitFor(3);

    assert.equal(next.result.isError, false);
    assert.match(next.result.content[0].text, /^No answer yet/);
    server.stdin.end();
    await server.done;
});

function delayedGet(fetchImpl, started) {
    return async (url, options) => {
        if (new URL(url).pathname === '/api/get') {
            started();
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return fetchImpl(url, options);
    };
}

function createGetSignal() {
    let started;
    const promise = new Promise((resolve) => {
        started = resolve;
    });
    return {promise, started};
}

const savedPath = (response) => /^Secret saved to (.+) \(owner-only file\)/.exec(response.result.content[0].text)[1];

test('cancelling read_secret during the destructive read still delivers the result', async () => {
    const {link, encryptedMessage} = await createOrdinaryLink();
    const signal = createGetSignal();
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    const server = startServer({outDir, fetchImpl: delayedGet(async () => jsonResponse({status: 'ok', cryptedMessage: encryptedMessage, viewsLeft: 0}), signal.started)});
    server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'read_secret', arguments: {link}}});
    await signal.promise;
    server.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 1}});
    const response = await server.waitFor(1);

    assert.equal(response.result.isError, false);
    assert.equal(await readFile(savedPath(response), 'utf8'), 'ordinary text');
    server.stdin.end();
    await server.done;
});

test('cancelling collect_answer during the destructive read still delivers the result', async () => {
    const backend = createFakeServer();
    const signal = createGetSignal();
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    const server = startServer({outDir, fetchImpl: delayedGet(backend.fetchImpl, signal.started), sleep: async () => {}});
    server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'request_secret', arguments: {}}});
    const lines = (await server.waitFor(1)).result.content[0].text.split('\n');
    const requestId = lines[1].replace('request_id: ', '');
    await backend.answer(lines[0].split(': ').slice(1).join(': '), 'committed answer');

    server.send({jsonrpc: '2.0', id: 2, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: requestId}}});
    await signal.promise;
    server.send({jsonrpc: '2.0', method: 'notifications/cancelled', params: {requestId: 2}});
    const response = await server.waitFor(2);
    assert.equal(await readFile(savedPath(response), 'utf8'), 'committed answer');

    server.send({jsonrpc: '2.0', id: 3, method: 'tools/call', params: {name: 'collect_answer', arguments: {request_id: requestId}}});
    assert.match((await server.waitFor(3)).result.content[0].text, /^Unknown request_id/);
    server.stdin.end();
    await server.done;
});

test('ending stdin waits for a committed read to finish writing its file', async () => {
    const {link, encryptedMessage} = await createOrdinaryLink();
    const signal = createGetSignal();
    const outDir = join(await mkdtemp(join(tmpdir(), '1time-test-')), 'out');
    const server = startServer({outDir, fetchImpl: delayedGet(async () => jsonResponse({status: 'ok', cryptedMessage: encryptedMessage, viewsLeft: 0}), signal.started)});
    server.send({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'read_secret', arguments: {link}}});
    await signal.promise;
    server.stdin.end();
    await server.done;

    const [file] = await readdir(outDir);
    assert.equal(await readFile(join(outDir, file), 'utf8'), 'ordinary text');
    assert.equal(server.parsed().some((message) => message.id === 1), false);
});

test('read_secret refuses a file link before creating a file or fetching', async () => {
    const harness = await createHarness();
    const result = await harness.tool('read_secret', {link: `${host}/f/#${'a'.repeat(42)}`});

    assert.equal(result.isError, true);
    assert.equal(resultText(result), 'This is a file link. Use "1time read-file" for it.');
    assert.equal(harness.backend.calls.length, 0);
    await assert.rejects(readdir(harness.outDir), {code: 'ENOENT'});
});
