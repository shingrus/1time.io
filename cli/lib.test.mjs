import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, basename, resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';

import {cancelSecretRequest, createSecretLink, createSecretRequest, getRequestStatus, revealSecret, run, waitForAnswer} from './lib.mjs';
import {createShortToken, encryptSecretBytes, encryptSecretMessage, encryptShortSecretBytes, encryptShortSecretMessage, getRandomString, hashReadToken, hashSecretKey} from './protocol.mjs';
import {decryptRequestNote, deriveRequestAuth, encryptRequestAnswer, parseRequestLink} from './requestProtocol.mjs';
const chunkBytes = 4 * 1024 * 1024;

// v3 saves upload SHA-256(readToken); reads still send the token itself. These
// tests therefore assert that the two are related by a hash, NOT that they are
// equal — equality was the v2 property, and asserting it would silently pin the
// weaker scheme back in place. Mirrors TestInteropVectorFromProtocolMjs on the
// Go side, and hashes the token's hex string for the same reason.
function sha256Hex(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

function createWritableCapture() {
    let output = '';
    return {
        stream: {
            write(chunk) {
                output += String(chunk);
            },
        },
        getOutput() {
            return output;
        },
    };
}

// Stands in for /api/saveFile's chunked path: answers {"status":"ok"} per
// chunk and the id only for the last one, and keeps the stored ciphertext.
// Fields come from the multipart body; u, i and n from the query.
function createChunkServer(newId) {
    const chunks = [];
    const requests = [];
    return {
        requests,
        encryptedBytes: () => new Uint8Array(Buffer.concat(chunks)),
        fetchImpl: async (url, options) => {
            const params = new URL(url).searchParams;
            const index = Number(params.get('i'));
            const form = options.body;
            requests.push({url, params, form, headers: options.headers});
            chunks[index] = Buffer.from(await form.get('file').arrayBuffer());
            const isLast = index === Number(params.get('n')) - 1;
            return new Response(JSON.stringify(isLast ? {status: 'ok', newId: newId ?? form.get('id')} : {status: 'ok'}), {
                status: 200,
                headers: {'Content-Type': 'application/json'},
            });
        },
    };
}

function createStdin(input, isTTY = false) {
    const stream = Readable.from(input === '' ? [] : [input]);
    stream.isTTY = isTTY;
    return stream;
}

test('run send prefers stdin over env and prints the created link', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let requestBody = null;

    const exitCode = await run(['send', '--host', '1time.example'], {
        stdin: createStdin('secret from stdin'),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {
            '1TIME_SECRET': 'secret from env',
        },
        fetchImpl: async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(stderr.getOutput(), '');
    assert.equal(requestBody.duration, 86400);
    assert.match(stdout.getOutput(), /^https:\/\/1time\.example\/v\/#/);
});

test('run send warns when the secret is passed as a positional argv argument', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();

    const exitCode = await run(['send', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async (_url, options) => ({
            ok: true,
            json: async () => ({
                status: 'ok',
                newId: JSON.parse(options.body).id,
            }),
        }),
    });

    assert.equal(exitCode, 0);
    assert.match(stderr.getOutput(), /Warning: passing the secret in argv/);
    assert.match(stdout.getOutput(), /^https:\/\/1time\.io\/v\/#/);
});

test('run send accepts compact --expires-in day and hour units', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let requestBody = null;

    const exitCode = await run(['send', '--expires-in', '2d23h', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(requestBody.duration, 255600);
    assert.match(stderr.getOutput(), /Warning: passing the secret in argv/);
    assert.match(stdout.getOutput(), /^https:\/\/1time\.io\/v\/#/);
});

test('run send accepts --expires-in equals form', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let requestBody = null;

    const exitCode = await run(['send', '--expires-in=2d23h', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(requestBody.duration, 255600);
    assert.match(stderr.getOutput(), /Warning: passing the secret in argv/);
    assert.match(stdout.getOutput(), /^https:\/\/1time\.io\/v\/#/);
});

test('run send rejects --expires-in units in reverse order', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--expires-in', '23h2d', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"23h2d": use d and h units/);
});

test('run send accepts --expires-in at the maximum boundary', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let requestBody = null;

    const exitCode = await run(['send', '--expires-in', '30d', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(requestBody.duration, 2592000);
    assert.match(stderr.getOutput(), /Warning: passing the secret in argv/);
    assert.match(stdout.getOutput(), /^https:\/\/1time\.io\/v\/#/);
});

test('run send rejects whitespace inside --expires-in', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--expires-in', '2d 23h', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"2d 23h": use d and h units/);
});

test('run send rejects zero --expires-in values', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--expires-in', '0d', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"0d": duration must be greater than 0/);
});

test('run send rejects empty --expires-in values', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--expires-in', '', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /Invalid expires-in value "": use d and h units/);
});

test('run send rejects --expires-in above the maximum', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--expires-in', '30d1h', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"30d1h": maximum is 30d/);
});

test('run send rejects unsupported --expires-in units', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--expires-in', '30m', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"30m": use d and h units/);
});

test('run send rejects duplicate --expires-in units', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--expires-in', '1d2d', 'argv secret'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"1d2d": use d and h units/);
});

test('run send sends the default view count', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let requestBody = null;

    const exitCode = await run(['send'], {
        stdin: createStdin('secret from stdin'),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(requestBody.views, 1);
});

test('run send accepts --views', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let requestBody = null;

    const exitCode = await run(['send', '--views', '3'], {
        stdin: createStdin('secret from stdin'),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async (_url, options) => {
            requestBody = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(stderr.getOutput(), '');
    assert.equal(requestBody.views, 3);
    assert.match(stdout.getOutput(), /^https:\/\/1time\.io\/v\/#/);
});

test('run send rejects --views above the maximum', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--views', '11'], {
        stdin: createStdin('secret from stdin'),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"11": use a whole number between 1 and 10/);
});

test('run send rejects non-numeric --views values', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--views', '2.5'], {
        stdin: createStdin('secret from stdin'),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"2\.5": use a whole number between 1 and 10/);
});

test('every api request carries the src=cli marker and the 1time-cli User-Agent', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const sourcePath = join(sourceDir, 'report.txt');
    await writeFile(sourcePath, 'round-trip file');

    const requests = [];
    const captureRequest = (url, options) => {
        requests.push({url, options});
    };

    const sendStdout = createWritableCapture();
    let storedPayload = null;
    await run(['send', '--host', 'http://127.0.0.1:8080'], {
        stdin: createStdin('marker secret'),
        stdout: sendStdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        fetchImpl: async (url, options) => {
            captureRequest(url, options);
            storedPayload = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({status: 'ok', newId: JSON.parse(options.body).id}),
            };
        },
    });

    await run(['read', sendStdout.getOutput().trim()], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: createWritableCapture().stream,
        env: {},
        fetchImpl: async (url, options) => {
            captureRequest(url, options);
            return {
                ok: true,
                json: async () => ({status: 'ok', cryptedMessage: storedPayload.secretMessage}),
            };
        },
    });

    const sendFileStdout = createWritableCapture();
    const fileServer = createChunkServer();
    await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: sendFileStdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        fetchImpl: async (url, options) => {
            captureRequest(url, options);
            return fileServer.fetchImpl(url, options);
        },
    });

    await run(['read-file', sendFileStdout.getOutput().trim()], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: createWritableCapture().stream,
        env: {},
        cwd: outputDir,
        fetchImpl: async (url, options) => {
            captureRequest(url, options);
            return new Response(fileServer.encryptedBytes(), {
                status: 200,
                headers: {'Content-Type': 'application/octet-stream'},
            });
        },
    });

    assert.deepEqual(requests.map(({url}) => new URL(url).pathname), [
        '/api/saveSecret',
        '/api/get',
        '/api/saveFile',
        '/api/getFile',
    ]);

    for (const {url, options} of requests) {
        assert.equal(new URL(url).searchParams.get('src'), 'cli', `missing src=cli on ${url}`);
        assert.match(options.headers['User-Agent'], /^1time-cli\/\d+\.\d+\.\d+$/, `missing 1time-cli User-Agent on ${url}`);
    }
});

test('run send reports a missing --views value instead of throwing', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send', '--views'], {
        stdin: createStdin('secret from stdin'),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /--views <value>' argument missing/);
});

test('run send-file reports a missing --views value instead of throwing', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send-file', '--views'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /--views <value>' argument missing/);
});

test('run reports unparsable arguments for every command instead of throwing', async () => {
    for (const argv of [
        ['send', '--host'],
        ['send', '--unknown-flag'],
        ['read', '--host'],
        ['send-file', '--expires-in'],
        ['read-file', '--out'],
    ]) {
        const stdout = createWritableCapture();
        const stderr = createWritableCapture();

        const exitCode = await run(argv, {
            stdin: createStdin('', true),
            stdout: stdout.stream,
            stderr: stderr.stream,
            env: {},
            fetchImpl: async () => {
                throw new Error('should not fetch');
            },
        });

        assert.equal(exitCode, 1, `expected exit code 1 for ${argv.join(' ')}`);
        assert.equal(stdout.getOutput(), '', `expected empty stdout for ${argv.join(' ')}`);
        assert.notEqual(stderr.getOutput(), '', `expected an error on stderr for ${argv.join(' ')}`);
    }
});

test('createSecretLink makes a 24-character short link and sends the derived id with v 4', async () => {
    let body;
    const link = await createSecretLink({
        secret: 'short secret',
        fetchImpl: async (_url, options) => {
            body = JSON.parse(options.body);
            return {ok: true, json: async () => ({status: 'ok', newId: body.id})};
        },
    });

    const token = link.split('#')[1];
    assert.match(link, /^https:\/\/1time\.io\/v\/#[A-Za-z0-9_-]{24}$/);
    assert.equal(body.v, 4);
    assert.equal(body.id.length, 24);
    assert.equal(JSON.stringify(body).includes(token.slice(0, 22)), false);
});

test('createSecretLink repeats a 503 retry answer with the identical request, then succeeds', async () => {
    const bodies = [];
    const link = await createSecretLink({
        secret: 'retry me',
        retryDelaysMs: [0, 0, 0],
        fetchImpl: async (_url, options) => {
            bodies.push(options.body);
            if (bodies.length < 3) {
                return new Response(JSON.stringify({status: 'retry'}), {status: 503});
            }
            return new Response(JSON.stringify({status: 'ok', newId: JSON.parse(options.body).id}), {status: 200});
        },
    });

    assert.match(link, /#[A-Za-z0-9_-]{24}$/);
    assert.equal(bodies.length, 3);
    assert.deepEqual(bodies[0], bodies[2]);
});

test('createSecretLink gives up after three repeats and never retries a bare 503, exists or a wrong id', async () => {
    const attempts = async (response) => {
        let calls = 0;
        const error = await createSecretLink({
            secret: 'x',
            retryDelaysMs: [0, 0, 0],
            fetchImpl: async () => {
                calls++;
                return response();
            },
        }).catch((failure) => failure);
        return {calls, message: error.message};
    };

    const endless = await attempts(() => new Response(JSON.stringify({status: 'retry'}), {status: 503}));
    assert.deepEqual(endless, {calls: 4, message: 'Request failed with status 503'});
    assert.deepEqual(await attempts(() => new Response('', {status: 503})), {calls: 1, message: 'Request failed with status 503'});
    assert.deepEqual(await attempts(() => new Response(JSON.stringify({status: 'exists'}), {status: 200})), {calls: 1, message: 'Could not create the link. Try again.'});
    assert.deepEqual(
        await attempts(() => new Response(JSON.stringify({status: 'ok', newId: 'x'.repeat(24)}), {status: 200})),
        {calls: 1, message: 'Failed to create secret link'},
    );
});

test('createSecretLink reports a wrong clock and a server that does not know short links', async () => {
    const answer = (body) => createSecretLink({secret: 'x', fetchImpl: async () => new Response(JSON.stringify(body), {status: 200})}).catch((error) => error.message);

    assert.match(await answer({status: 'clock', newId: '0'}), /device clock seems off/);
    assert.match(await answer({status: 'error', newId: '0'}), /too large, or the server, if self-hosted, does not support short links yet/);
});

test('run read reports the remaining views on stderr', async () => {
    let storedPayload = null;
    const createdLink = await createSecretLink({
        secret: 'multi-view secret',
        views: 3,
        fetchImpl: async (_url, options) => {
            storedPayload = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    const stdout = createWritableCapture();
    const stderr = createWritableCapture();

    const exitCode = await run(['read', createdLink], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => ({
            ok: true,
            json: async () => ({
                status: 'ok',
                cryptedMessage: storedPayload.secretMessage,
                viewsLeft: 2,
            }),
        }),
    });

    assert.equal(exitCode, 0);
    assert.equal(storedPayload.views, 3);
    assert.equal(stdout.getOutput(), 'multi-view secret\n');
    assert.equal(stderr.getOutput(), 'This link has 2 views remaining.\n');
});

test('createSecretLink and revealSecret round-trip through the API protocol', async () => {
    let storedPayload = null;
    const createdLink = await createSecretLink({
        host: 'https://1time.io',
        secret: 'round-trip secret',
        fetchImpl: async (_url, options) => {
            storedPayload = JSON.parse(options.body);
            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    newId: JSON.parse(options.body).id,
                }),
            };
        },
    });

    const {secret: decryptedSecret} = await revealSecret({
        link: createdLink,
        fetchImpl: async (_url, options) => {
            const requestBody = JSON.parse(options.body);
            assert.equal(requestBody.id, storedPayload.id);
            assert.equal(sha256Hex(requestBody.hashedKey), storedPayload.readTokenHash);

            return {
                ok: true,
                json: async () => ({
                    status: 'ok',
                    cryptedMessage: storedPayload.secretMessage,
                }),
            };
        },
    });

    assert.equal(decryptedSecret, 'round-trip secret');
});

test('revealSecret opens a 24-char short link with the derived id and read token', async () => {
    const token = createShortToken(86400);
    const sealed = await encryptShortSecretMessage('short secret', token);

    const {secret} = await revealSecret({
        link: `https://1time.io/v/#${token}`,
        fetchImpl: async (_url, options) => {
            const requestBody = JSON.parse(options.body);
            assert.equal(requestBody.id, sealed.id);
            assert.equal(requestBody.hashedKey, sealed.hashedKey);
            return {ok: true, json: async () => ({status: 'ok', cryptedMessage: sealed.encryptedMessage})};
        },
    });

    assert.equal(secret, 'short secret');
});

test('revealSecret asks for a passphrase on a protected short link', async () => {
    const token = createShortToken(86400);
    const sealed = await encryptShortSecretMessage('short secret', token, 'phrase');

    await assert.rejects(revealSecret({
        link: `https://1time.io/v/#${token}`,
        fetchImpl: async (_url, options) => {
            assert.equal(JSON.parse(options.body).id, sealed.id);
            return {ok: true, json: async () => ({status: 'wrong key'})};
        },
    }), /requires a passphrase/);
});

test('a short link outside its window is reported as read or expired without a request', async () => {
    const token = createShortToken(86400, Date.now() - 10 * 86400000);

    await assert.rejects(revealSecret({
        link: `https://1time.io/v/#${token}`,
        fetchImpl: async () => assert.fail('no request may be sent'),
    }), /already been read or has expired/);

    const stderr = createWritableCapture();
    const exitCode = await run(['read-file', `https://1time.io/f/#${token}`], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => assert.fail('no request may be sent'),
    });
    assert.notEqual(exitCode, 0);
    assert.match(stderr.getOutput(), /already been downloaded or has expired/);
});

test('read-file downloads a protected short file link', async () => {
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const token = createShortToken(86400);
    const meta = new TextEncoder().encode(JSON.stringify({name: 'short.txt', type: 'text/plain', size: 5}));
    const packed = new Uint8Array(4 + meta.length + 5);
    new DataView(packed.buffer).setUint32(0, meta.length);
    packed.set(meta, 4);
    packed.set(new TextEncoder().encode('hello'), 4 + meta.length);
    const sealed = await encryptShortSecretBytes(packed, token, 'phrase');

    const stdout = createWritableCapture();
    const exitCode = await run(['read-file', `https://1time.io/f/#${token}`, '--passphrase', 'phrase'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        cwd: outputDir,
        fetchImpl: async (_url, options) => {
            const requestBody = JSON.parse(options.body);
            assert.equal(requestBody.id, sealed.id);
            assert.equal(requestBody.hashedKey, sealed.hashedKey);
            return new Response(sealed.encryptedBytes, {status: 200, headers: {'Content-Type': 'application/octet-stream'}});
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(await readFile(stdout.getOutput().trim(), 'utf8'), 'hello');
});

test('run send-file uploads a file and prints the created file link', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), '1time-cli-send-file-'));
    const sourcePath = join(tempDir, 'secret.txt');
    await writeFile(sourcePath, 'file from cli');

    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    const server = createChunkServer();

    const exitCode = await run(['send-file', '--host', '1time.example', sourcePath], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: server.fetchImpl,
    });

    assert.equal(exitCode, 0);
    assert.equal(stderr.getOutput(), '');
    assert.equal(server.requests.length, 1);
    const [{params, form}] = server.requests;
    assert.match(params.get('u'), /^[A-Za-z0-9_-]{22}$/);
    assert.equal(params.get('i'), '0');
    assert.equal(params.get('n'), '1');
    assert.equal(form.get('v'), '4');
    assert.equal(form.get('id').length, 24);
    assert.equal(form.get('duration'), '86400');
    assert.match(form.get('readTokenHash'), /^[0-9a-f]{64}$/);
    assert.ok(form.get('file') instanceof Blob);
    assert.match(stdout.getOutput(), /^https:\/\/1time\.example\/f\/#[A-Za-z0-9_-]{24}\n$/);
});

test('run send-file accepts --expires-in', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), '1time-cli-send-file-'));
    const sourcePath = join(tempDir, 'secret.txt');
    await writeFile(sourcePath, 'file from cli');

    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    const server = createChunkServer();

    const exitCode = await run(['send-file', '--expires-in', '23h', sourcePath], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: server.fetchImpl,
    });

    assert.equal(exitCode, 0);
    assert.equal(stderr.getOutput(), '');
    assert.equal(server.requests[0].form.get('duration'), '82800');
    assert.match(stdout.getOutput(), /^https:\/\/1time\.io\/f\/#/);
});

test('run send-file accepts --views and omits the field for single downloads', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), '1time-cli-send-file-'));
    const sourcePath = join(tempDir, 'secret.txt');
    await writeFile(sourcePath, 'file from cli');

    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    const server = createChunkServer();

    const io = {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: server.fetchImpl,
    };

    assert.equal(await run(['send-file', '--views', '5', sourcePath], io), 0);
    assert.equal(await run(['send-file', sourcePath], io), 0);

    assert.equal(stderr.getOutput(), '');
    assert.equal(server.requests[0].form.get('views'), '5');
    assert.equal(server.requests[1].form.get('views'), null);
});

test('run send-file rejects --views below the minimum', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), '1time-cli-send-file-'));
    const sourcePath = join(tempDir, 'secret.txt');
    await writeFile(sourcePath, 'file from cli');

    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['send-file', '--views', '0', sourcePath], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /"0": use a whole number between 1 and 10/);
});

test('run read-file reports the remaining downloads on stderr', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const sourcePath = join(sourceDir, 'report.txt');
    await writeFile(sourcePath, 'round-trip file');

    const sendStdout = createWritableCapture();
    const server = createChunkServer();

    const sendExitCode = await run(['send-file', '--views', '3', sourcePath], {
        stdin: createStdin('', true),
        stdout: sendStdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        fetchImpl: server.fetchImpl,
    });

    assert.equal(sendExitCode, 0);

    const readStdout = createWritableCapture();
    const readStderr = createWritableCapture();
    const readExitCode = await run(['read-file', sendStdout.getOutput().trim()], {
        stdin: createStdin('', true),
        stdout: readStdout.stream,
        stderr: readStderr.stream,
        env: {},
        cwd: outputDir,
        fetchImpl: async () => new Response(server.encryptedBytes(), {
            status: 200,
            headers: {
                'Content-Type': 'application/octet-stream',
                'X-1Time-Views-Left': '2',
            },
        }),
    });

    assert.equal(readExitCode, 0);
    assert.equal(readStderr.getOutput(), 'This link has 2 downloads remaining.\n');
    assert.equal(await readFile(readStdout.getOutput().trim(), 'utf8'), 'round-trip file');
});

test('run read-file downloads the decrypted file into the current directory', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const sourcePath = join(sourceDir, 'report.txt');
    await writeFile(sourcePath, 'round-trip file');

    const sendStdout = createWritableCapture();
    const server = createChunkServer();

    const sendExitCode = await run(['send-file', '--passphrase', 'extra-passphrase', sourcePath], {
        stdin: createStdin('', true),
        stdout: sendStdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        fetchImpl: server.fetchImpl,
    });
    const storedReadTokenHash = server.requests[0].form.get('readTokenHash');

    assert.equal(sendExitCode, 0);
    const createdLink = sendStdout.getOutput().trim();

    const readStdout = createWritableCapture();
    const readStderr = createWritableCapture();
    const readExitCode = await run(['read-file', '--passphrase', 'extra-passphrase', createdLink], {
        stdin: createStdin('', true),
        stdout: readStdout.stream,
        stderr: readStderr.stream,
        env: {},
        cwd: outputDir,
        fetchImpl: async (_url, options) => {
            const requestBody = JSON.parse(options.body);
            assert.equal(requestBody.id, server.requests[0].form.get('id'));
            assert.equal(sha256Hex(requestBody.hashedKey), storedReadTokenHash);

            return new Response(server.encryptedBytes(), {
                status: 200,
                headers: {'Content-Type': 'application/octet-stream'},
            });
        },
    });

    assert.equal(readExitCode, 0);
    assert.equal(readStderr.getOutput(), `${passphraseWarningLine()}${consumedLine()}`);
    const outputPath = readStdout.getOutput().trim();
    assert.equal(outputPath, resolve(outputDir, basename(sourcePath)));
    assert.equal(await readFile(outputPath, 'utf8'), 'round-trip file');
});

test('read-file reports when a passphrase-protected file link is missing the passphrase', async () => {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();

    const exitCode = await run(['read-file', 'https://1time.io/f/#AbCdEfGhIjKlMnOpQr-_file123456789abcdefghi'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        fetchImpl: async () => new Response(JSON.stringify({
            status: 'wrong key',
        }), {
            status: 200,
            headers: {'Content-Type': 'application/json'},
        }),
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.match(stderr.getOutput(), /requires the correct passphrase/i);
});

test('read-file picks a unique filename when the decrypted name already exists', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const sourcePath = join(sourceDir, 'report.txt');
    const existingPath = join(outputDir, basename(sourcePath));
    await writeFile(sourcePath, 'round-trip file');
    await writeFile(existingPath, 'existing file');

    const sendStdout = createWritableCapture();
    const server = createChunkServer();

    const sendExitCode = await run(['send-file', '--passphrase', 'extra-passphrase', sourcePath], {
        stdin: createStdin('', true),
        stdout: sendStdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        fetchImpl: server.fetchImpl,
    });
    const storedReadTokenHash = server.requests[0].form.get('readTokenHash');

    assert.equal(sendExitCode, 0);
    const createdLink = sendStdout.getOutput().trim();

    const readStdout = createWritableCapture();
    const readStderr = createWritableCapture();
    const readExitCode = await run(['read-file', '--passphrase', 'extra-passphrase', createdLink], {
        stdin: createStdin('', true),
        stdout: readStdout.stream,
        stderr: readStderr.stream,
        env: {},
        cwd: outputDir,
        fetchImpl: async (_url, options) => {
            const requestBody = JSON.parse(options.body);
            assert.equal(requestBody.id, server.requests[0].form.get('id'));
            assert.equal(sha256Hex(requestBody.hashedKey), storedReadTokenHash);

            return new Response(server.encryptedBytes(), {
                status: 200,
                headers: {'Content-Type': 'application/octet-stream'},
            });
        },
    });

    assert.equal(readExitCode, 0);
    assert.equal(readStderr.getOutput(), `${passphraseWarningLine()}${consumedLine()}`);

    const outputPath = readStdout.getOutput().trim();
    assert.equal(outputPath, resolve(outputDir, 'report (1).txt'));
    assert.equal(await readFile(outputPath, 'utf8'), 'round-trip file');
    assert.equal(await readFile(existingPath, 'utf8'), 'existing file');
});

test('read-file fails before fetching when --out already exists', async () => {
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const targetPath = join(outputDir, 'existing.txt');
    await writeFile(targetPath, 'existing file');

    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    let fetchCalled = false;

    const exitCode = await run(['read-file', '--out', targetPath, 'https://1time.io/f/#AbCdEfGhIjKlMnOpQr-_file123456789abcdefghi'], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: stderr.stream,
        env: {},
        cwd: outputDir,
        fetchImpl: async () => {
            fetchCalled = true;
            throw new Error('should not fetch');
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.equal(fetchCalled, false);
    assert.match(stderr.getOutput(), /already exists/i);
});

function passphraseWarningLine() {
    return 'Warning: passing the passphrase in argv may leak via shell history or process listings.\n';
}

function consumedLine() {
    return 'This link is now consumed and has been deleted from the server.\n';
}

test('send-file splits a large file into fixed-size chunks and read-file reassembles it', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const sourcePath = join(sourceDir, 'large.bin');
    const content = randomBytes(chunkBytes * 2 + 12345);
    await writeFile(sourcePath, content);

    const server = createChunkServer();
    const sendStdout = createWritableCapture();
    const io = {stdin: createStdin('', true), stderr: createWritableCapture().stream, env: {}, cwd: outputDir};
    assert.equal(await run(['send-file', sourcePath], {...io, stdout: sendStdout.stream, fetchImpl: server.fetchImpl}), 0);

    assert.deepEqual(server.requests.map(({params}) => [params.get('i'), params.get('n')]), [['0', '3'], ['1', '3'], ['2', '3']]);
    assert.equal(new Set(server.requests.map(({params}) => params.get('u'))).size, 1);
    const token = sendStdout.getOutput().trim().split('#')[1];
    for (const {url, form} of server.requests) {
        assert.equal(url.includes(token.slice(0, 22)), false);
        for (const value of form.values()) {
            assert.equal(typeof value === 'string' && value.includes(token.slice(0, 22)), false);
        }
    }
    assert.equal(new Set(server.requests.map(({form}) => form.get('id'))).size, 1);
    assert.deepEqual(server.requests.map(({form}) => form.get('v')), ['4', '4', '4']);
    const sizes = await Promise.all(server.requests.map(({form}) => form.get('file').size));
    assert.deepEqual(sizes.slice(0, 2), [chunkBytes, chunkBytes]);
    const encrypted = server.encryptedBytes();

    const readStdout = createWritableCapture();
    assert.equal(await run(['read-file', sendStdout.getOutput().trim()], {
        ...io,
        stdout: readStdout.stream,
        fetchImpl: async () => new Response(encrypted, {status: 200, headers: {'Content-Type': 'application/octet-stream'}}),
    }), 0);
    assert.deepEqual(await readFile(readStdout.getOutput().trim()), content);
});

test('send-file resends only the chunk whose request failed', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'large.bin');
    await writeFile(sourcePath, randomBytes(chunkBytes + 10));

    const server = createChunkServer();
    const failures = [new TypeError('fetch failed'), 502];
    const sent = [];
    const stdout = createWritableCapture();
    const exitCode = await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        retryDelaysMs: [0, 0, 0],
        fetchImpl: async (url, options) => {
            const index = new URL(url).searchParams.get('i');
            sent.push(index);
            if (index === '1' && failures.length > 0) {
                const failure = failures.shift();
                if (failure instanceof Error) {
                    throw failure;
                }
                return new Response('', {status: failure});
            }
            return server.fetchImpl(url, options);
        },
    });

    assert.equal(exitCode, 0);
    assert.deepEqual(sent, ['0', '1', '1', '1']);
    assert.match(stdout.getOutput(), /\/f\/#[A-Za-z0-9_-]{24}\n$/);
});

test('send-file gives up on a chunk the server rejects', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'small.txt');
    await writeFile(sourcePath, 'rejected');

    let calls = 0;
    const stderr = createWritableCapture();
    const exitCode = await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: stderr.stream,
        env: {},
        retryDelaysMs: [0, 0, 0],
        fetchImpl: async () => {
            calls++;
            return new Response(JSON.stringify({status: 'error'}), {status: 413});
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(calls, 1);
    assert.match(stderr.getOutput(), /status 413/);
});

test('send-file tells the user to update a server that refuses short links, without retrying', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'large.bin');
    await writeFile(sourcePath, randomBytes(chunkBytes + 500));

    let calls = 0;
    const stderr = createWritableCapture();
    const exitCode = await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: stderr.stream,
        env: {},
        retryDelaysMs: [0, 0],
        fetchImpl: async () => {
            calls++;
            return new Response(JSON.stringify({status: 'error'}), {status: 400});
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(calls, 1);
    assert.match(stderr.getOutput(), /too large, or the server, if self-hosted, does not support short links yet/);
});

test('send-file reports a wrong clock, a taken id and a different final id without re-uploading', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'small.txt');
    await writeFile(sourcePath, 'answers');

    for (const [body, message] of [
        [{status: 'clock'}, /device clock seems off/],
        [{status: 'exists'}, /Could not create the link/],
        [{status: 'ok', newId: 'x'.repeat(24)}, /Failed to create file link/],
    ]) {
        let calls = 0;
        const stderr = createWritableCapture();
        const exitCode = await run(['send-file', sourcePath], {
            stdin: createStdin('', true),
            stdout: createWritableCapture().stream,
            stderr: stderr.stream,
            env: {},
            retryDelaysMs: [0, 0],
            fetchImpl: async () => {
                calls++;
                return new Response(JSON.stringify(body), {status: 200});
            },
        });
        assert.equal(exitCode, 1, JSON.stringify(body));
        assert.equal(calls, 1, JSON.stringify(body));
        assert.match(stderr.getOutput(), message);
    }
});

test('send-file retries a chunk on 429 or a Cloudflare 52x and fails once every attempt is used', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'small.txt');
    await writeFile(sourcePath, 'throttled');

    const server = createChunkServer();
    const transient = [429, 524];
    const recovered = await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: createWritableCapture().stream,
        env: {},
        retryDelaysMs: [0, 0],
        fetchImpl: async (url, options) => {
            if (transient.length > 0) {
                return new Response('', {status: transient.shift()});
            }
            return server.fetchImpl(url, options);
        },
    });
    assert.equal(recovered, 0);
    assert.equal(transient.length, 0);

    let calls = 0;
    const stderr = createWritableCapture();
    const exhausted = await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: stderr.stream,
        env: {},
        retryDelaysMs: [0, 0],
        fetchImpl: async () => {
            calls++;
            throw new TypeError('fetch failed');
        },
    });
    assert.equal(exhausted, 1);
    assert.equal(calls, 3);
    assert.match(stderr.getOutput(), /fetch failed/);
});

test('send-file fails on an error body or a finished upload without an id', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'small.txt');
    await writeFile(sourcePath, 'rejected');

    for (const body of [{status: 'error'}, {status: 'ok'}]) {
        let calls = 0;
        const stderr = createWritableCapture();
        const exitCode = await run(['send-file', sourcePath], {
            stdin: createStdin('', true),
            stdout: createWritableCapture().stream,
            stderr: stderr.stream,
            env: {},
            retryDelaysMs: [0, 0],
            fetchImpl: async () => {
                calls++;
                return new Response(JSON.stringify(body), {status: 200, headers: {'Content-Type': 'application/json'}});
            },
        });
        assert.equal(exitCode, 1, JSON.stringify(body));
        assert.equal(calls, 1, JSON.stringify(body));
        assert.match(stderr.getOutput(), body.status === 'error' ? /does not support short links yet/ : /Failed to create file link/);
    }
});

test('send-file repeats a chunk that gets 503 retry at completion', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'large.bin');
    await writeFile(sourcePath, randomBytes(chunkBytes + 10));

    const server = createChunkServer();
    let refused = 0;
    const exitCode = await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: createWritableCapture().stream,
        env: {},
        retryDelaysMs: [0, 0],
        fetchImpl: async (url, options) => {
            if (new URL(url).searchParams.get('i') === '1' && refused++ === 0) {
                return new Response(JSON.stringify({status: 'retry'}), {status: 503});
            }
            return server.fetchImpl(url, options);
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(refused, 2);
});

test('send-file blames the server only for a 400 on the first chunk', async () => {
    const sourceDir = await mkdtemp(join(tmpdir(), '1time-cli-source-'));
    const sourcePath = join(sourceDir, 'large.bin');
    await writeFile(sourcePath, randomBytes(chunkBytes + 10));

    const server = createChunkServer();
    const stderr = createWritableCapture();
    const exitCode = await run(['send-file', sourcePath], {
        stdin: createStdin('', true),
        stdout: createWritableCapture().stream,
        stderr: stderr.stream,
        env: {},
        retryDelaysMs: [0, 0],
        fetchImpl: async (url, options) => {
            if (new URL(url).searchParams.get('i') === '1') {
                return new Response(JSON.stringify({status: 'error'}), {status: 400});
            }
            return server.fetchImpl(url, options);
        },
    });

    assert.equal(exitCode, 1);
    assert.match(stderr.getOutput(), /status 400/);
    assert.doesNotMatch(stderr.getOutput(), /short links/);
});

test('revealSecret still reads a legacy 42-character link', async () => {
    const randomKey = getRandomString(20);
    const id = getRandomString(22);
    const sealed = await encryptSecretMessage('legacy secret', randomKey);
    let sentHashedKey;

    const {secret} = await revealSecret({
        link: `https://1time.io/v/#${randomKey}${id}`,
        fetchImpl: async (_url, options) => {
            const body = JSON.parse(options.body);
            assert.equal(body.id, id);
            sentHashedKey = body.hashedKey;
            return {ok: true, json: async () => ({status: 'ok', cryptedMessage: sealed.encryptedMessage})};
        },
    });

    assert.equal(secret, 'legacy secret');
    assert.equal(sha256Hex(sentHashedKey), sealed.readTokenHash);
});

test('read-file still reads a legacy 42-character file link with a passphrase', async () => {
    const outputDir = await mkdtemp(join(tmpdir(), '1time-cli-output-'));
    const randomKey = getRandomString(20);
    const id = getRandomString(22);
    const content = Buffer.from('legacy file body');
    const meta = Buffer.from(JSON.stringify({name: 'legacy.txt', type: 'text/plain', size: content.length}));
    const packed = Buffer.concat([Buffer.alloc(4), meta, content]);
    packed.writeUInt32BE(meta.length, 0);
    const sealed = await encryptSecretBytes(new Uint8Array(packed), `pw${randomKey}`);
    let sentHashedKey;

    const stdout = createWritableCapture();
    const exitCode = await run(['read-file', '--passphrase', 'pw', `https://1time.io/f/#${randomKey}${id}`], {
        stdin: createStdin('', true),
        stdout: stdout.stream,
        stderr: createWritableCapture().stream,
        env: {},
        cwd: outputDir,
        fetchImpl: async (_url, options) => {
            const body = JSON.parse(options.body);
            assert.equal(body.id, id);
            sentHashedKey = body.hashedKey;
            return new Response(sealed.encryptedBytes, {status: 200, headers: {'Content-Type': 'application/octet-stream'}});
        },
    });

    assert.equal(exitCode, 0);
    assert.equal(sha256Hex(sentHashedKey), sealed.readTokenHash);
    assert.deepEqual(await readFile(stdout.getOutput().trim()), content);
});

const requestHost = '1time.example';
const answerLinkPattern = /^https:\/\/1time\.example\/v\/#r\.([A-Za-z0-9_-]{65})$/;

function jsonResponse(body, status = 200) {
    return new Response(JSON.stringify(body), {status, headers: {'Content-Type': 'application/json'}});
}

function createRequestServer({omitPending = false, statusFaults = []} = {}) {
    const state = {created: null, cryptedMessage: null, gone: false, cancelBody: null, calls: [], faults: [...statusFaults]};
    const server = {
        state,
        calls: state.calls,
        paths: (path) => state.calls.filter((call) => call.path === path),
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
            state.calls.push({url, path, body, headers: options.headers, signal: options.signal});
            if (path === '/api/request') {
                if (body.cancel) {
                    state.cancelBody = body;
                    return jsonResponse({status: 'ok', newId: '0'});
                }
                state.created = body;
                return jsonResponse({status: 'ok', newId: body.id});
            }
            if (path === '/api/secretStatus') {
                const fault = state.faults.shift();
                if (fault === 'throw') {
                    throw new Error('network down');
                }
                if (fault) {
                    return jsonResponse({status: 'error'}, fault);
                }
                const [id] = body.ids;
                if (state.cryptedMessage) {
                    return jsonResponse({status: 'ok', secrets: {[id]: true}, ...(!omitPending && {pending: []})});
                }
                if (omitPending) {
                    return jsonResponse({status: 'ok', secrets: {}});
                }
                return jsonResponse({status: 'ok', secrets: {}, pending: state.gone ? [] : [id]});
            }
            if (path === '/api/get') {
                assert.equal(body.id, state.created.id);
                if (await hashReadToken(body.hashedKey) !== state.created.readTokenHash) {
                    return jsonResponse({status: 'wrong key'});
                }
                return jsonResponse({status: 'ok', cryptedMessage: state.cryptedMessage});
            }
            throw new Error(`unexpected path ${path}`);
        },
    };
    return server;
}

function createClock() {
    const clock = {value: Date.now(), sleeps: []};
    clock.now = () => clock.value;
    clock.sleep = async (ms) => {
        clock.sleeps.push(ms);
        clock.value += ms;
        await clock.onSleep?.(clock.sleeps.length);
    };
    return clock;
}

async function runRequest(args, server, extraIo = {}) {
    const stdout = createWritableCapture();
    const stderr = createWritableCapture();
    const exitCode = await run(['request', '--host', requestHost, ...args], {
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetchImpl: server.fetchImpl,
        retryDelayMs: 0,
        ...extraIo,
    });
    return {exitCode, stdout: stdout.getOutput(), stderr: stderr.getOutput()};
}

test('request without --wait prints the request link and the private answer link', async () => {
    const server = createRequestServer();
    const {exitCode, stdout, stderr} = await runRequest([], server);

    assert.equal(exitCode, 0);
    const lines = stdout.split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[2], '');
    const [requestLink, answerLink] = lines;
    const {requestKey} = parseRequestLink(requestLink);
    const posted = server.state.created;
    assert.equal(requestLink, `https://${requestHost}/r/#${requestKey}`);
    assert.equal(posted.id.length, 23);
    assert.match(posted.readTokenHash, /^[0-9a-f]{64}$/);
    assert.match(posted.answerTokenHash, /^[0-9a-f]{64}$/);
    assert.equal(posted.expiry, requestKey.slice(-2));
    assert.equal(posted.duration, 86400);
    assert.equal('note' in posted, false);
    const match = answerLinkPattern.exec(answerLink);
    assert.ok(match);
    assert.equal(match[1].slice(0, 22), requestKey);
    assert.equal(match[1].slice(-23), posted.id);
    assert.ok(stderr.includes('Request link'));
    assert.equal(stderr.includes('/v/#r.'), false);
    assert.ok(stderr.includes('"1time read <this link>"'));
    const call = server.calls[0];
    assert.equal(new URL(call.url).searchParams.get('src'), 'cli');
    assert.match(call.headers['User-Agent'], /^1time-cli\/\d/);
});

test('request --note is encrypted with the note key and --expires-in sets the duration', async () => {
    const server = createRequestServer();
    const {exitCode, stdout} = await runRequest(['--note', '  Stripe test key  ', '--expires-in', '2d3h'], server);

    assert.equal(exitCode, 0);
    const {requestKey} = parseRequestLink(stdout.split('\n')[0]);
    assert.equal(server.state.created.duration, 2 * 86400 + 3 * 3600);
    assert.equal(await decryptRequestNote(server.state.created.note, requestKey), 'Stripe test key');
});

test('request retries with fresh keys on exists and gives up after three attempts', async () => {
    const ids = [];
    const existsThenOk = async (_url, options) => {
        const body = JSON.parse(options.body);
        ids.push(body.id);
        return jsonResponse(ids.length < 2 ? {status: 'exists', newId: '0'} : {status: 'ok', newId: body.id});
    };
    const first = await runRequest([], {fetchImpl: existsThenOk});
    assert.equal(first.exitCode, 0);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);

    let calls = 0;
    const alwaysExists = async () => {
        calls++;
        return jsonResponse({status: 'exists', newId: '0'});
    };
    const second = await runRequest([], {fetchImpl: alwaysExists});
    assert.equal(second.exitCode, 1);
    assert.equal(calls, 3);
    assert.equal(second.stderr, 'Failed to create request\n');
    assert.equal(second.stdout, '');
});

test('request reports a clock problem and other failures', async () => {
    const clock = await runRequest([], {fetchImpl: async () => jsonResponse({status: 'clock', newId: '0'})});
    assert.equal(clock.exitCode, 1);
    assert.equal(clock.stderr, 'Your computer clock seems off. Fix it and try again.\n');

    const failed = await runRequest([], {fetchImpl: async () => jsonResponse({status: 'error', newId: '0'})});
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.stderr, 'Failed to create request\n');
});

test('request retries once on 503 retry and not on a bare 503', async () => {
    let calls = 0;
    const retryOnce = async (_url, options) => {
        calls++;
        if (calls === 1) {
            return jsonResponse({status: 'retry'}, 503);
        }
        return jsonResponse({status: 'ok', newId: JSON.parse(options.body).id});
    };
    assert.equal((await runRequest([], {fetchImpl: retryOnce})).exitCode, 0);
    assert.equal(calls, 2);

    let bareCalls = 0;
    const bare = await runRequest([], {fetchImpl: async () => {
        bareCalls++;
        return new Response('', {status: 503});
    }});
    assert.equal(bare.exitCode, 1);
    assert.equal(bareCalls, 1);
});

test('request validates note, duration and positionals before any fetch', async () => {
    let calls = 0;
    const server = {fetchImpl: async () => {
        calls++;
        return jsonResponse({status: 'ok'});
    }};

    const longNote = await runRequest(['--note', 'a'.repeat(81)], server);
    assert.equal(longNote.exitCode, 1);
    assert.equal(longNote.stderr, 'Note is too long: maximum is 80 characters.\n');

    const longDuration = await runRequest(['--expires-in', '8d'], server);
    assert.equal(longDuration.exitCode, 1);
    assert.ok(longDuration.stderr.includes('maximum is 7d'));

    const positional = await runRequest(['something'], server);
    assert.equal(positional.exitCode, 1);
    assert.equal(positional.stderr, 'request takes no positional arguments.\n');

    assert.equal(calls, 0);
    assert.equal((await runRequest(['--note', 'a'.repeat(80), '--expires-in', '7d'], createRequestServer())).exitCode, 0);
});

test('request --wait prints only the secret on stdout and never the answer link', async () => {
    const server = createRequestServer();
    const clock = createClock();
    clock.onSleep = async (count) => {
        if (count === 2) {
            await server.answer(`https://${requestHost}/r/#${requestKeyFromStderr}`, 'the secret');
        }
    };
    let requestKeyFromStderr = '';
    const stderr = createWritableCapture();
    const stdout = createWritableCapture();
    const originalWrite = stderr.stream.write;
    stderr.stream.write = (chunk) => {
        originalWrite(chunk);
        requestKeyFromStderr = /\/r\/#([A-Za-z0-9_-]{22})/.exec(stderr.getOutput())?.[1] ?? '';
    };

    const exitCode = await run(['request', '--host', requestHost, '--wait'], {
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetchImpl: server.fetchImpl,
        sleep: clock.sleep,
        now: clock.now,
        retryDelayMs: 0,
    });

    assert.equal(exitCode, 0);
    assert.equal(stdout.getOutput(), 'the secret\n');
    assert.ok(stderr.getOutput().startsWith(`Request link — send it to the person who has the secret:\nhttps://${requestHost}/r/#`));
    assert.ok(stderr.getOutput().includes('Press Ctrl-C to cancel.'));
    for (const output of [stdout.getOutput(), stderr.getOutput()]) {
        assert.equal(output.includes('/v/#r.'), false);
        assert.equal(output.includes('Private answer link'), false);
    }
    assert.deepEqual(clock.sleeps, [30000, 30000]);
    const [getCall] = server.paths('/api/get');
    assert.equal(new URL(getCall.url).searchParams.get('r'), '1');
    assert.equal(new URL(getCall.url).searchParams.get('src'), 'cli');
    assert.equal(await hashReadToken(getCall.body.hashedKey), server.state.created.readTokenHash);
    assert.equal(server.paths('/api/get').length, 1);
});

test('request --wait slows its polling after 10 minutes and after 1 hour', async () => {
    const server = createRequestServer();
    const clock = createClock();
    let requestLink = '';
    const stderr = createWritableCapture();
    clock.onSleep = async (count) => {
        if (count === 80) {
            requestLink = /(https:\/\/\S+\/r\/#\S+)/.exec(stderr.getOutput())[1];
            await server.answer(requestLink, 'late');
        }
    };
    const stdout = createWritableCapture();

    const exitCode = await run(['request', '--host', requestHost, '--wait', '--expires-in', '3h'], {
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetchImpl: server.fetchImpl,
        sleep: clock.sleep,
        now: clock.now,
        retryDelayMs: 0,
    });

    assert.equal(exitCode, 0);
    assert.equal(stdout.getOutput(), 'late\n');
    assert.ok(clock.sleeps.every((ms) => ms >= 30000));
    assert.equal(clock.sleeps[19], 30000);
    assert.equal(clock.sleeps[20], 60000);
    assert.equal(clock.sleeps[69], 60000);
    assert.equal(clock.sleeps[70], 120000);
    assert.equal(server.paths('/api/secretStatus').length, 80);
});

test('request --wait ends with the expiry message when nobody answers', async () => {
    const server = createRequestServer();
    const clock = createClock();
    const {exitCode, stdout, stderr} = await runRequest(['--wait', '--expires-in', '1h'], server, {sleep: clock.sleep, now: clock.now});

    assert.equal(exitCode, 1);
    assert.equal(stdout, '');
    assert.ok(stderr.endsWith('The request expired without an answer.\n'));
    assert.equal(server.paths('/api/get').length, 0);
    assert.equal(clock.sleeps.length, 70);
    assert.equal(stderr.includes('/v/#r.'), false);
});

test('request --wait stops when the server reports the request gone', async () => {
    const server = createRequestServer();
    const clock = createClock();
    clock.onSleep = () => {
        server.state.gone = true;
    };
    const {exitCode, stdout, stderr} = await runRequest(['--wait'], server, {sleep: clock.sleep, now: clock.now});

    assert.equal(exitCode, 1);
    assert.equal(stdout, '');
    assert.ok(stderr.endsWith('The request expired or was cancelled before an answer arrived.\n'));
    assert.equal(server.paths('/api/get').length, 0);
});

test('request --wait keeps waiting through status errors and a missing pending field', async () => {
    const server = createRequestServer({omitPending: true, statusFaults: ['throw', 500]});
    const clock = createClock();
    let requestLink = '';
    const stderr = createWritableCapture();
    const stdout = createWritableCapture();
    clock.onSleep = async (count) => {
        if (count === 4) {
            requestLink = /(https:\/\/\S+\/r\/#\S+)/.exec(stderr.getOutput())[1];
            await server.answer(requestLink, 'after errors');
        }
    };

    const exitCode = await run(['request', '--host', requestHost, '--wait'], {
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetchImpl: server.fetchImpl,
        sleep: clock.sleep,
        now: clock.now,
        retryDelayMs: 0,
    });

    assert.equal(exitCode, 0);
    assert.equal(stdout.getOutput(), 'after errors\n');
    assert.equal(server.paths('/api/secretStatus').length, 4);
});

test('request --wait cancels the request when interrupted', async () => {
    const server = createRequestServer();
    const clock = createClock();
    const controller = new AbortController();
    clock.onSleep = (count) => {
        if (count === 2) {
            controller.abort();
        }
    };
    const {exitCode, stdout, stderr} = await runRequest(['--wait'], server, {sleep: clock.sleep, now: clock.now, signal: controller.signal});

    assert.equal(exitCode, 130);
    assert.equal(stdout, '');
    assert.ok(stderr.endsWith('Cancelled. The request link no longer works.\n'));
    assert.equal(stderr.includes('/v/#r.'), false);
    const {cancelBody} = server.state;
    assert.equal(cancelBody.id, server.state.created.id);
    assert.equal(await hashReadToken(cancelBody.cancel), server.state.created.readTokenHash);
    assert.equal(server.paths('/api/get').length, 0);
});

test('request --wait says it stopped when the cancel does not go through', async () => {
    const server = createRequestServer();
    const controller = new AbortController();
    const clock = createClock();
    clock.onSleep = () => controller.abort();
    const failingCancel = async (url, options) => {
        if (JSON.parse(options.body).cancel) {
            throw new Error('offline');
        }
        return server.fetchImpl(url, options);
    };
    const {exitCode, stdout, stderr} = await runRequest(['--wait'], {fetchImpl: failingCancel}, {sleep: clock.sleep, now: clock.now, signal: controller.signal});

    assert.equal(exitCode, 130);
    assert.equal(stdout, '');
    assert.ok(stderr.endsWith('Stopped waiting.\n'));
});

test('waitForAnswer throws ABORTED for an already aborted signal and passes the signal to status calls', async () => {
    const server = createRequestServer();
    const request = await createSecretRequest({host: requestHost, fetchImpl: server.fetchImpl});
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(waitForAnswer({request, fetchImpl: server.fetchImpl, signal: aborted.signal, sleep: async () => {}}), {code: 'ABORTED'});

    const controller = new AbortController();
    let sleeps = 0;
    await assert.rejects(waitForAnswer({
        request,
        fetchImpl: server.fetchImpl,
        signal: controller.signal,
        sleep: async () => {
            if (++sleeps === 2) {
                controller.abort();
            }
        },
        now: () => request.expiresAt - 1,
    }), {code: 'ABORTED'});
    assert.equal(server.paths('/api/secretStatus')[0].signal, controller.signal);
});

test('waitForAnswer reports failed status calls', async () => {
    const server = createRequestServer({statusFaults: ['throw']});
    const request = await createSecretRequest({host: requestHost, fetchImpl: server.fetchImpl});
    const errors = [];
    const controller = new AbortController();
    let sleeps = 0;

    await assert.rejects(waitForAnswer({
        request,
        fetchImpl: server.fetchImpl,
        signal: controller.signal,
        onStatusError: (error) => errors.push(error.message),
        sleep: async () => {
            if (++sleeps === 3) {
                controller.abort();
            }
        },
        now: () => request.expiresAt - 1,
    }), {code: 'ABORTED'});
    assert.deepEqual(errors, ['network down']);
});

test('the default sleep returns early on abort and leaves no timer behind', async () => {
    const server = createRequestServer();
    const request = await createSecretRequest({host: requestHost, fetchImpl: server.fetchImpl});
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 5);

    const started = Date.now();
    await assert.rejects(waitForAnswer({request, fetchImpl: server.fetchImpl, signal: controller.signal}), {code: 'ABORTED'});
    assert.ok(Date.now() - started < 1000);
});

test('getRequestStatus and cancelSecretRequest follow the documented answers', async () => {
    const respond = (body) => async () => jsonResponse(body);
    const args = {origin: `https://${requestHost}`, id: 'abc'};
    assert.equal(await getRequestStatus({...args, fetchImpl: respond({secrets: {abc: true}, pending: []})}), 'answered');
    assert.equal(await getRequestStatus({...args, fetchImpl: respond({secrets: {}, pending: ['abc']})}), 'waiting');
    assert.equal(await getRequestStatus({...args, fetchImpl: respond({secrets: {}})}), 'waiting');
    assert.equal(await getRequestStatus({...args, fetchImpl: respond({secrets: {}, pending: []})}), 'gone');
    assert.equal(await cancelSecretRequest({...args, readToken: 'tok', fetchImpl: respond({status: 'no message'})}), 'no message');
});

async function createAnsweredRequest(text = 'the answer') {
    const server = createRequestServer();
    const request = await createSecretRequest({host: requestHost, fetchImpl: server.fetchImpl});
    await server.answer(request.requestLink, text);
    return {server, request};
}

test('read accepts the private answer link as a URL, a fragment and a bare token', async () => {
    const {server, request} = await createAnsweredRequest('read me');
    const bare = request.answerLink.slice(request.answerLink.indexOf('#') + 1);
    assert.ok(bare.startsWith('r.'));

    for (const link of [request.answerLink, `#${bare}`, bare]) {
        const stdout = createWritableCapture();
        const exitCode = await run(['read', '--host', requestHost, link], {
            stdout: stdout.stream,
            stderr: createWritableCapture().stream,
            fetchImpl: server.fetchImpl,
        });
        assert.equal(exitCode, 0);
        assert.equal(stdout.getOutput(), 'read me\n');
    }

    const getCalls = server.paths('/api/get');
    assert.equal(getCalls.length, 3);
    for (const call of getCalls) {
        assert.equal(new URL(call.url).searchParams.get('r'), '1');
        assert.equal(call.body.id, request.id);
        assert.equal(await hashReadToken(call.body.hashedKey), server.state.created.readTokenHash);
    }
    assert.equal(getCalls[0].body.hashedKey, await hashSecretKey(request.requesterKey));
});

test('read rejects malformed answer links without any request', async () => {
    const good = (await createSecretRequest({host: requestHost, fetchImpl: createRequestServer().fetchImpl})).answerLink;
    const body = good.slice(good.indexOf('#r.') + 3);
    const bad = [
        `r.${body.slice(0, 64)}`,
        `r.${body}a`,
        `r.${body.slice(0, 64)}!`,
        `#r.${body.slice(0, 64)}`,
        `https://${requestHost}/v/#r.${body}a`,
        'r.',
    ];
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        return jsonResponse({status: 'ok'});
    };

    for (const link of bad) {
        await assert.rejects(revealSecret({host: requestHost, link, fetchImpl}), {message: 'Invalid answer link'});
    }
    assert.equal(calls, 0);
});

test('read answer reports no message and a damaged link', async () => {
    const {request} = await createAnsweredRequest();
    const withStatus = (status) => async () => jsonResponse({status});

    await assert.rejects(
        revealSecret({link: request.answerLink, fetchImpl: withStatus('no message')}),
        {message: 'No answer to read: it was already read, has not arrived yet, or the request expired.'},
    );
    await assert.rejects(
        revealSecret({link: request.answerLink, fetchImpl: withStatus('wrong key')}),
        {message: 'This answer link is damaged.'},
    );
});

test('read answer retries only on an explicit 503 retry', async () => {
    const {server, request} = await createAnsweredRequest('after retry');
    let calls = 0;
    const retryOnce = async (url, options) => {
        calls++;
        return calls === 1 ? jsonResponse({status: 'retry'}, 503) : server.fetchImpl(url, options);
    };
    const result = await revealSecret({link: request.answerLink, fetchImpl: retryOnce, retryDelayMs: 0});
    assert.equal(result.secret, 'after retry');
    assert.equal(calls, 2);

    let bareCalls = 0;
    await assert.rejects(revealSecret({
        link: request.answerLink,
        retryDelayMs: 0,
        fetchImpl: async () => {
            bareCalls++;
            return new Response('', {status: 503});
        },
    }), {message: 'Request failed with status 503'});
    assert.equal(bareCalls, 1);

    let networkCalls = 0;
    await assert.rejects(revealSecret({
        link: request.answerLink,
        retryDelayMs: 0,
        fetchImpl: async () => {
            networkCalls++;
            throw new Error('offline');
        },
    }), {message: 'offline'});
    assert.equal(networkCalls, 1);

    let alwaysRetryCalls = 0;
    await assert.rejects(revealSecret({
        link: request.answerLink,
        retryDelayMs: 0,
        fetchImpl: async () => {
            alwaysRetryCalls++;
            return jsonResponse({status: 'retry'}, 503);
        },
    }), (error) => error.status === 503 && error.body.status === 'retry');
    assert.equal(alwaysRetryCalls, 3);
});

test('the client option sets src and User-Agent on request calls', async () => {
    const server = createRequestServer();
    const client = {source: 'mcp', userAgent: 'x/1'};
    const request = await createSecretRequest({host: requestHost, fetchImpl: server.fetchImpl, client});
    await server.answer(request.requestLink, 'hi');
    await getRequestStatus({origin: request.origin, id: request.id, fetchImpl: server.fetchImpl, client});
    await revealSecret({link: request.answerLink, fetchImpl: server.fetchImpl, client});
    await cancelSecretRequest({origin: request.origin, id: request.id, readToken: request.readToken, fetchImpl: server.fetchImpl, client});

    assert.equal(server.calls.length, 4);
    for (const call of server.calls) {
        assert.equal(new URL(call.url).searchParams.get('src'), 'mcp');
        assert.equal(call.headers['User-Agent'], 'x/1');
    }
});

test('createSecretRequest returns the links, keys and expiry', async () => {
    const server = createRequestServer();
    const request = await createSecretRequest({host: requestHost, note: 'hello', expiresInSeconds: 3600, fetchImpl: server.fetchImpl, now: 1_000_000});

    assert.equal(request.origin, `https://${requestHost}`);
    assert.equal(request.expiresAt, 1_000_000 + 3600 * 1000);
    assert.equal(request.requestLink, `https://${requestHost}/r/#${request.requestKey}`);
    assert.equal(request.answerLink, `https://${requestHost}/v/#r.${request.requestKey}${request.requesterKey}${request.id}`);
    assert.equal(request.readToken, await hashSecretKey(request.requesterKey));
    assert.equal(server.state.created.duration, 3600);
});

test('cli protocol copies are byte-identical to the frontend sources', async () => {
    for (const file of ['protocol.mjs', 'requestProtocol.mjs']) {
        const synced = await readFile(new URL(`./${file}`, import.meta.url));
        const source = await readFile(new URL(`../frontend/src/lib/${file}`, import.meta.url));
        assert.ok(synced.equals(source), `${file} drifted from frontend/src/lib/${file}; run npm run sync:protocol`);
    }
});

test('synced request protocol matches the section 9 vectors of the agent spec', async () => {
    const {id, answerToken} = await deriveRequestAuth('K7bQ2mXp9vRt4nLw8zYcFM');
    assert.equal(id, 'MtxwP6-02-Co0y_jndcqfwo');
    assert.equal(answerToken, '102b1be909f7e99646ea454b7e8bd0fb8939b0e437060fb926ed9622f2b4febb');
    assert.equal(await hashReadToken(answerToken), 'eb0a05e18675e22822169c92a6aff135fc16bd3e7266573dba483c364ef2f298');
    const readToken = await hashSecretKey('Zp3xVn8QwLr5TcYb2MkD');
    assert.equal(readToken, '4d2c8d0003da635eeff3e7e3294c0cb0a0e35aa97303f02245c52de005aa7d22');
    assert.equal(await hashReadToken(readToken), '57433359823d4e40cc260882a14a9e40a793c1a5f07c76b7b9b96a2748ad6d78');
});

test('request --wait explains an unreadable answer', async () => {
    const server = createRequestServer();
    const clock = createClock();
    const stderrCapture = createWritableCapture();
    const stdout = createWritableCapture();
    clock.onSleep = async () => {
        const requestLink = /(https:\/\/\S+\/r\/#\S+)/.exec(stderrCapture.getOutput())[1];
        await server.answer(requestLink, 'lost');
    };
    const failingGet = async (url, options) => {
        if (new URL(url).pathname === '/api/get') {
            return new Response('', {status: 503});
        }
        return server.fetchImpl(url, options);
    };

    const exitCode = await run(['request', '--host', requestHost, '--wait'], {
        stdout: stdout.stream,
        stderr: stderrCapture.stream,
        fetchImpl: failingGet,
        sleep: clock.sleep,
        now: clock.now,
        retryDelayMs: 0,
    });

    assert.equal(exitCode, 1);
    assert.equal(stdout.getOutput(), '');
    assert.ok(stderrCapture.getOutput().includes('The answer arrived but could not be read (Request failed with status 503). It cannot be recovered; ask for it again with a new request.\n'));
});

test('createSecretRequest rejects an invalid duration before any fetch', async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        return jsonResponse({status: 'ok'});
    };
    for (const expiresInSeconds of [0, -5, 1.5, NaN, 7 * 86400 + 1, '3600']) {
        await assert.rejects(
            createSecretRequest({host: requestHost, expiresInSeconds, fetchImpl}),
            {message: 'Invalid request duration: use 1 second to 7 days.'},
        );
    }
    assert.equal(calls, 0);
});

test('read of a file link fails before any fetch', async () => {
    let calls = 0;
    const stderr = createWritableCapture();
    const exitCode = await run(['read', `https://1time.io/f/#${'a'.repeat(42)}`], {
        stdout: createWritableCapture().stream,
        stderr: stderr.stream,
        fetchImpl: async () => {
            calls++;
            return jsonResponse({status: 'no message'});
        },
    });

    assert.equal(exitCode, 1);
    assert.equal(stderr.getOutput(), 'This is a file link. Use "1time read-file" for it.\n');
    assert.equal(calls, 0);
    await assert.rejects(revealSecret({link: `/f/${'a'.repeat(42)}`, fetchImpl: async () => {
        calls++;
    }}), {message: 'This is a file link. Use "1time read-file" for it.'});
    assert.equal(calls, 0);
});

test('request --wait tries the read again after a 429', async () => {
    const server = createRequestServer();
    const clock = createClock();
    const stderr = createWritableCapture();
    const stdout = createWritableCapture();
    const events = [];
    let getCalls = 0;
    clock.onSleep = async (count) => {
        events.push('sleep');
        if (count === 1) {
            await server.answer(/(https:\/\/\S+\/r\/#\S+)/.exec(stderr.getOutput())[1], 'after 429');
        }
    };
    const limitedOnce = async (url, options) => {
        if (new URL(url).pathname === '/api/get') {
            events.push('get');
            if (++getCalls === 1) {
                return new Response('', {status: 429});
            }
        }
        return server.fetchImpl(url, options);
    };

    const exitCode = await run(['request', '--host', requestHost, '--wait'], {
        stdout: stdout.stream,
        stderr: stderr.stream,
        fetchImpl: limitedOnce,
        sleep: clock.sleep,
        now: clock.now,
        retryDelayMs: 0,
    });

    assert.equal(exitCode, 0);
    assert.equal(stdout.getOutput(), 'after 429\n');
    assert.deepEqual(events, ['sleep', 'get', 'sleep', 'get']);
    assert.ok(clock.sleeps.every((ms) => ms >= 30000));
});

test('a large secret reaches a slow reader on a pipe in full', async () => {
    const secret = 'x'.repeat(1_000_000);
    let secretMessage;
    const link = await createSecretLink({
        host: 'http://127.0.0.1',
        secret,
        fetchImpl: async (_url, options) => {
            secretMessage = JSON.parse(options.body).secretMessage;
            return {ok: true, json: async () => ({status: 'ok', newId: JSON.parse(options.body).id})};
        },
    });
    const httpServer = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({status: 'ok', cryptedMessage: secretMessage, viewsLeft: 0}));
        });
    });
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const {port} = httpServer.address();

    try {
        const child = spawn(process.execPath, [new URL('./index.mjs', import.meta.url).pathname, 'read', link.split('#')[1], '--host', `http://127.0.0.1:${port}`], {stdio: ['ignore', 'pipe', 'ignore']});
        const closed = new Promise((resolve) => child.on('close', resolve));
        await new Promise((resolve) => setTimeout(resolve, 300));
        const chunks = [];
        child.stdout.on('data', (chunk) => chunks.push(chunk));
        const exitCode = await closed;

        assert.equal(exitCode, 0);
        assert.equal(Buffer.concat(chunks).length, secret.length + 1);
    } finally {
        httpServer.close();
    }
});
