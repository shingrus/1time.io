// Self-contained (no backend) proof that the synced protocol.mjs still
// round-trips and that the link format matches /v/. `pretest` re-syncs the
// copy first, so a stale protocol.mjs is caught here. For an end-to-end check
// against a running backend, use scripts/smoke-test.mjs instead.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    ProtocolConstants,
    buildSecretLink,
    decryptSecretMessage,
    decryptShortSecretMessage,
    encryptSecretMessage,
    getRandomString,
    hashSecretKey,
    normalizeOrigin,
    parseSecretLink,
} from '../protocol.mjs';

test('encrypt -> decrypt round-trips and the auth hash is stable', async () => {
    const secret = `unit ${getRandomString(12)}`;
    const key = getRandomString(ProtocolConstants.randomKeyLen);
    const {encryptedMessage, hashedKey} = await encryptSecretMessage(secret, key);

    assert.equal(await hashSecretKey(key), hashedKey);
    assert.equal(await decryptSecretMessage(encryptedMessage, key), secret);
});

test('secret link parses back to its key and id', () => {
    const key = getRandomString(ProtocolConstants.randomKeyLen);
    // A real storage id is always storageIdLen base64url chars; parseSecretLink
    // now enforces that, so a short stand-in would be rejected as a broken link.
    const id = getRandomString(ProtocolConstants.storageIdLen);
    const parsed = parseSecretLink(buildSecretLink('https://1time.io', key, id));

    assert.equal(parsed.randomKey, key);
    assert.equal(parsed.id, id);
});

test('normalizeOrigin allows loopback http but rejects public http', () => {
    assert.equal(normalizeOrigin('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
    assert.throws(() => normalizeOrigin('http://example.com'));
});

const listener = {addListener() {}};
globalThis.chrome = {runtime: {onInstalled: listener, onMessage: listener}, contextMenus: {onClicked: listener}, commands: {onCommand: listener}};
const {createOneTimeLink} = await import('../background.js');

const saveWith = (calls, answer) => {
    globalThis.fetch = async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({url, body});
        return typeof answer === 'function' ? answer(body) : {ok: true, status: 200, json: async () => answer};
    };
};

test('createOneTimeLink makes a 24-character short link and sends only id, hash and ciphertext', async () => {
    const calls = [];
    saveWith(calls, (body) => ({ok: true, status: 200, json: async () => ({status: 'ok', newId: body.id})}));
    const link = await createOneTimeLink('https://1time.io', 'secret', 3600, 'pass', 2);
    const token = new URL(link).hash.slice(1);

    assert.equal(new URL(link).pathname, '/v/');
    assert.equal(token.length, 24);
    assert.equal(parseSecretLink(link).format, 'short');
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/api\/saveSecret\?src=ext$/);
    assert.equal(calls[0].body.v, 4);
    assert.equal(calls[0].body.id.length, 24);
    assert.equal(calls[0].body.views, 2);
    assert.equal(JSON.stringify(calls[0].body).includes(token.slice(0, 22)), false);
});

test('createOneTimeLink repeats a 503 retry answer, then succeeds with the same request', async () => {
    const calls = [];
    let n = 0;
    saveWith(calls, (body) => (n++ < 2
        ? {ok: false, status: 503, json: async () => ({status: 'retry'})}
        : {ok: true, status: 200, json: async () => ({status: 'ok', newId: body.id})}));
    await createOneTimeLink('https://1time.io', 'secret', 3600, '', 1, [1, 1, 1]);

    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].body, calls[2].body);
});

test('createOneTimeLink fails once, with the right message, on a bare 503, exists or a wrong id', async () => {
    for (const [answer, message] of [
        [() => ({ok: false, status: 503, json: async () => null}), /HTTP 503/],
        [() => ({ok: true, status: 200, json: async () => ({status: 'exists'})}), /Could not create the link/],
        [() => ({ok: true, status: 200, json: async () => ({status: 'ok', newId: 'x'.repeat(24)})}), /rejected the secret/],
    ]) {
        const calls = [];
        saveWith(calls, answer);
        await assert.rejects(createOneTimeLink('https://1time.io', 'secret', 3600, '', 1, [1, 1, 1]), message);
        assert.equal(calls.length, 1);
    }
});

test('createOneTimeLink gives up after three repeats of an endless 503 retry', async () => {
    const calls = [];
    saveWith(calls, () => ({ok: false, status: 503, json: async () => ({status: 'retry'})}));
    await assert.rejects(createOneTimeLink('https://1time.io', 'secret', 3600, '', 1, [1, 1, 1]), /HTTP 503/);
    assert.equal(calls.length, 4);
});

test('createOneTimeLink encrypts under token plus passphrase and sends exactly the documented fields', async () => {
    const calls = [];
    saveWith(calls, (body) => ({ok: true, status: 200, json: async () => ({status: 'ok', newId: body.id})}));
    const link = await createOneTimeLink('https://1time.io', 'with pass', 3600, 'pass');
    const token = new URL(link).hash.slice(1);

    assert.deepEqual(Object.keys(calls[0].body).sort(), ['duration', 'id', 'readTokenHash', 'secretMessage', 'v']);
    assert.equal(await decryptShortSecretMessage(calls[0].body.secretMessage, token, 'pass'), 'with pass');
    await assert.rejects(decryptShortSecretMessage(calls[0].body.secretMessage, token, ''));
});

test('createOneTimeLink says the clock is off and that an old server must be updated', async () => {
    saveWith([], {status: 'clock', newId: '0'});
    await assert.rejects(createOneTimeLink('https://1time.io', 's', 3600), /device clock/);
    saveWith([], {status: 'error', newId: '0'});
    await assert.rejects(createOneTimeLink('https://1time.io', 's', 3600), /too large, or the server, if self-hosted/);
});
