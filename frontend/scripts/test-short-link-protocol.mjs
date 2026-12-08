import assert from 'node:assert/strict';
import test from 'node:test';

import {
    createShortToken,
    decryptSecretBytes,
    decryptShortSecretBytes,
    decryptShortSecretMessage,
    deriveShortLink,
    encryptShortSecretBytes,
    encryptShortSecretMessage,
    expiryCode,
    getLinkFormat,
    hashReadToken,
    isShortLinkInWindow,
    isValidLinkToken,
    parseSecretLink,
} from '../src/lib/protocol.mjs';

const dayMs = 86400000;
const now = Date.UTC(2026, 11, 3, 12);
const legacyToken = 'a'.repeat(20) + 'b'.repeat(22);

// Pinned in backend/storage_test.go (TestInteropVectorShortLink).
const vectorToken = 'AbCdEfGhIjKlMnOpQrStUvBa';
const vectorId = 'Ba2PbF8oDTGswHDoAF9jkS-g';
const vectorReadToken = '93cd872a75f87f25e162e516b450e698381eb831ed5027f93069315c9baa2482';
const vectorReadTokenHash = 'b8c478e99ddd29ced34cdc4f0d9fc22a570d7b7f175a0551dbbccb217e0fa514';
const vectorPassphrase = 'correct horse';
const vectorPassphraseReadToken = 'd417b1252ce098160c2cb90034ee253172d9aae982dae4bd1664debb01928209';
const vectorPassphraseReadTokenHash = '4b7afc4fe8c3a13f8818291852b6a56598384e153afccd19154d037023006356';

test('the short token is a 22-char key plus a 2-char marker', () => {
    const token = createShortToken(3600, now);

    assert.equal(token.length, 24);
    assert.equal(token.slice(-2), expiryCode(now, 3600));
    assert.match(token, /^[A-Za-z0-9_-]+$/);
    assert.match(token.slice(-1), /[A-Za-z0-9]/);
    assert.notEqual(createShortToken(3600, now), token);
});

test('vector: token to id, read token and hash', async () => {
    const plain = await deriveShortLink(vectorToken);
    assert.equal(plain.id, vectorId);
    assert.equal(plain.readToken, vectorReadToken);
    assert.equal(await hashReadToken(plain.readToken), vectorReadTokenHash);

    const protectedLink = await deriveShortLink(vectorToken, vectorPassphrase);
    assert.equal(protectedLink.id, vectorId);
    assert.equal(protectedLink.readToken, vectorPassphraseReadToken);
    assert.equal(await hashReadToken(protectedLink.readToken), vectorPassphraseReadTokenHash);
});

test('vector: creating a text link with a fixed IV (agent-spec V6)', async () => {
    const randomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
    Object.defineProperty(globalThis.crypto, 'getRandomValues', {
        configurable: true,
        value: (bytes) => (bytes.length === 12 ? bytes.set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) || bytes : randomValues(bytes)),
    });
    try {
        const plain = await encryptShortSecretMessage('hello from 1time', vectorToken);
        assert.equal(plain.id, vectorId);
        assert.equal(plain.readTokenHash, vectorReadTokenHash);
        assert.equal(plain.encryptedMessage, 'AAECAwQFBgcICQoL.4tY_-7goDqcZGnxoiVqIFv2tEzF_2K8HFMJZvtfRLgc');

        const protectedSecret = await encryptShortSecretMessage('hello from 1time', vectorToken, vectorPassphrase);
        assert.equal(protectedSecret.readTokenHash, vectorPassphraseReadTokenHash);
        assert.equal(protectedSecret.encryptedMessage, 'AAECAwQFBgcICQoL.MaZYxDpW9Mj_w9Ci3Xl_yap3h0DQKRZP1VoJA7QGZFI');
    } finally {
        Object.defineProperty(globalThis.crypto, 'getRandomValues', {configurable: true, value: randomValues});
    }
});

test('the id starts with the marker and has 24 characters', async () => {
    const token = createShortToken(86400, now);
    const {id} = await deriveShortLink(token);

    assert.equal(id.length, 24);
    assert.equal(id.slice(0, 2), token.slice(-2));
});

test('text round trip with and without a passphrase', async () => {
    const token = createShortToken(86400, now);

    const plain = await encryptShortSecretMessage('hello secret', token);
    assert.equal(plain.id, (await deriveShortLink(token)).id);
    assert.equal(plain.hashedKey, (await deriveShortLink(token)).readToken);
    assert.equal(plain.readTokenHash, await hashReadToken(plain.hashedKey));
    assert.equal(await decryptShortSecretMessage(plain.encryptedMessage, token), 'hello secret');

    const protectedSecret = await encryptShortSecretMessage('héllo 🔐', token, 'pass phrase');
    assert.equal(protectedSecret.id, plain.id);
    assert.notEqual(protectedSecret.hashedKey, plain.hashedKey);
    assert.equal(protectedSecret.hashedKey, (await deriveShortLink(token, 'pass phrase')).readToken);
    assert.equal(await decryptShortSecretMessage(protectedSecret.encryptedMessage, token, 'pass phrase'), 'héllo 🔐');
});

test('a wrong or missing passphrase finds the same id but neither reads nor decrypts', async () => {
    const token = createShortToken(86400, now);
    const sealed = await encryptShortSecretMessage('secret', token, 'right');

    assert.equal((await deriveShortLink(token)).id, sealed.id);
    assert.equal((await deriveShortLink(token, 'wrong')).id, sealed.id);
    assert.notEqual((await deriveShortLink(token, 'wrong')).readToken, sealed.hashedKey);
    assert.notEqual((await deriveShortLink(token)).readToken, sealed.hashedKey);
    await assert.rejects(decryptShortSecretMessage(sealed.encryptedMessage, token, 'wrong'));
    await assert.rejects(decryptShortSecretMessage(sealed.encryptedMessage, token));
});

test('bytes round trip and the v2 salt cannot open a short secret', async () => {
    const token = createShortToken(86400, now);
    const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    const sealed = await encryptShortSecretBytes(bytes, token, 'p');

    assert.deepEqual(await decryptShortSecretBytes(sealed.encryptedBytes, token, 'p'), bytes);
    await assert.rejects(decryptSecretBytes(sealed.encryptedBytes, token + 'p'));
});

test('format detection tells legacy, short and broken apart', () => {
    assert.equal(getLinkFormat(legacyToken), 'legacy');
    assert.equal(getLinkFormat(vectorToken), 'short');
    assert.equal(getLinkFormat(vectorToken.slice(0, 23)), null);
    assert.equal(getLinkFormat(vectorToken + 'A'), null);
    assert.equal(getLinkFormat('k'.repeat(22) + 'A_'), null);
    assert.equal(getLinkFormat('k'.repeat(22) + 'A-'), null);
    assert.equal(getLinkFormat('k'.repeat(23) + '!'), null);
    assert.equal(getLinkFormat(''), null);
    assert.equal(isValidLinkToken(vectorToken), true);
    assert.equal(isValidLinkToken('k'.repeat(22) + 'A_'), false);
});

test('parseSecretLink returns the format and, for short links, the token only', () => {
    const short = parseSecretLink(`https://1time.io/v/#${vectorToken}`);
    assert.deepEqual(short, {origin: 'https://1time.io', token: vectorToken, format: 'short'});

    const legacy = parseSecretLink(`https://1time.io/f/#${legacyToken}`);
    assert.equal(legacy.format, 'legacy');
    assert.equal(legacy.randomKey, 'a'.repeat(20));
    assert.equal(legacy.id, 'b'.repeat(22));

    assert.throws(() => parseSecretLink(`https://1time.io/v/#${'k'.repeat(22)}A_`), /Invalid secret link/);
    assert.throws(() => parseSecretLink(`https://1time.io/v/#${vectorToken.slice(0, 20)}`), /Invalid secret link/);
});

test('the read window is 33 days ahead down to one day behind', () => {
    const today = Math.floor(now / dayMs);
    const tokenForDay = (day) => 'k'.repeat(22) + expiryCode(day * dayMs, 0);

    assert.equal(isShortLinkInWindow(tokenForDay(today), now), true);
    assert.equal(isShortLinkInWindow(tokenForDay(today + 33), now), true);
    assert.equal(isShortLinkInWindow(tokenForDay(today + 34), now), false);
    assert.equal(isShortLinkInWindow(tokenForDay(today - 1), now), true);
    assert.equal(isShortLinkInWindow(tokenForDay(today - 2), now), false);
    assert.equal(isShortLinkInWindow(tokenForDay(today + 3000), now), false);
    assert.equal(isShortLinkInWindow(tokenForDay(today + 3968 - 1), now), true);
});

test('the window follows the marker across the 3968-day wrap', () => {
    const wrapDay = 3968 * 10;
    const nearWrap = (wrapDay - 1) * dayMs;
    const token = 'k'.repeat(22) + expiryCode((wrapDay + 5) * dayMs, 0);

    assert.equal(isShortLinkInWindow(token, nearWrap), true);
    assert.equal(isShortLinkInWindow(token, (wrapDay + 40) * dayMs), false);
});

test('a 30-day secret from a sender one day ahead of the server is still readable', () => {
    const token = 'k'.repeat(22) + expiryCode(now + 86400000, 30 * 86400);

    assert.equal(isShortLinkInWindow(token, now), true);
});

test('a token minted for the longest duration stays readable until one day after its marker day', () => {
    const token = createShortToken(30 * 86400, now);

    assert.equal(isShortLinkInWindow(token, now), true);
    assert.equal(isShortLinkInWindow(token, now + 32 * dayMs), true);
    assert.equal(isShortLinkInWindow(token, now + 33 * dayMs), false);
});
