const {test} = require('node:test');
const assert = require('node:assert/strict');

globalThis.crypto ??= require('node:crypto').webcrypto;

const create = require('../creates/create_one_time_link');
const {createHash} = require('node:crypto');
const {
    parseSecretLink,
    decryptShortSecretMessage,
    deriveShortLink,
    isShortLinkInWindow,
    shortSaveSchemeVersion,
} = require('../lib/protocol.js');

function fakeZ(captured, reply) {
    return {
        request: async (opts) => {
            captured.calls = (captured.calls || 0) + 1;
            captured.url = opts.url;
            captured.body = opts.body;
            return {data: reply ? reply(opts.body) : {status: 'ok', newId: opts.body.id}};
        },
        errors: {
            Error: class ZError extends Error {
                constructor(message, code, status) {
                    super(message);
                    this.code = code;
                    this.status = status;
                }
            },
        },
    };
}

test('creates a 24-character link whose secret decrypts (no passphrase)', async () => {
    const captured = {};
    const out = await create.operation.perform(fakeZ(captured), {
        inputData: {secret: 'hunter2-correct-horse', duration_days: 1},
    });

    const {format, token} = parseSecretLink(out.link);
    assert.equal(format, 'short');
    assert.match(out.link, /\/v\/#[A-Za-z0-9_-]{24}$/);
    assert.ok(isShortLinkInWindow(token, Date.now()));
    assert.match(captured.url, /\/api\/saveSecret\?src=zap$/);
    assert.equal(captured.calls, 1);
    assert.equal(captured.body.duration, 86400);
    assert.equal(captured.body.v, shortSaveSchemeVersion);
    assert.equal(out.id, captured.body.id);

    const derived = await deriveShortLink(token);
    assert.equal(captured.body.id, derived.id);
    assert.equal(captured.body.readTokenHash, createHash('sha256').update(derived.readToken, 'utf8').digest('hex'));
    assert.equal(await decryptShortSecretMessage(captured.body.secretMessage, token), 'hunter2-correct-horse');

    assert.deepEqual(Object.keys(captured.body).sort(), ['duration', 'id', 'readTokenHash', 'secretMessage', 'v']);
    assert.ok(!JSON.stringify(captured.body).includes(token));
});

test('honors an extra passphrase (token + passphrase) without changing the id', async () => {
    const captured = {};
    const out = await create.operation.perform(fakeZ(captured), {
        inputData: {secret: 'db-password', passphrase: 'team-shared', duration_days: 7},
    });

    assert.equal(captured.body.duration, 7 * 86400);
    const {token} = parseSecretLink(out.link);
    assert.equal(await decryptShortSecretMessage(captured.body.secretMessage, token, 'team-shared'), 'db-password');
    await assert.rejects(decryptShortSecretMessage(captured.body.secretMessage, token));
    const derived = await deriveShortLink(token, 'team-shared');
    assert.equal(captured.body.id, (await deriveShortLink(token)).id);
    assert.equal(captured.body.readTokenHash, createHash('sha256').update(derived.readToken, 'utf8').digest('hex'));
});

test('the marker matches the chosen duration', async () => {
    const captured = {};
    const out = await create.operation.perform(fakeZ(captured), {inputData: {secret: 'x', duration_days: 30}});
    const {token} = parseSecretLink(out.link);
    assert.ok(isShortLinkInWindow(token, Date.now() + 29 * 86400 * 1000));
    assert.ok(!isShortLinkInWindow(token, Date.now() + 40 * 86400 * 1000));
});

for (const [status, message, code] of [
    ['clock', /clock/, 'ClockSkew'],
    ['exists', /try again/, 'IdTaken'],
    ['error', /does not support short links yet/, 'SaveRefused'],
]) {
    test(`${status} answer fails after one request`, async () => {
        const captured = {};
        await assert.rejects(
            create.operation.perform(fakeZ(captured, () => ({status})), {inputData: {secret: 'x'}}),
            (err) => message.test(err.message) && err.code === code,
        );
        assert.equal(captured.calls, 1);
    });
}

test('a wrong or missing id fails after one request', async () => {
    for (const reply of [
        () => ({status: 'ok', newId: 'ABxxxxxxxxxxxxxxxxxxxxxx'}),
        () => ({status: 'ok', newId: '0'}),
        () => ({status: 'ok'}),
        () => undefined,
    ]) {
        const captured = {};
        await assert.rejects(
            create.operation.perform(fakeZ(captured, reply), {inputData: {secret: 'x'}}),
            (err) => err.code === 'SaveFailed',
        );
        assert.equal(captured.calls, 1);
    }
});
