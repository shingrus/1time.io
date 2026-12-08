// Round-trips a secret through a running backend using the extension's
// protocol copy: short token -> saveSecret -> get -> decrypt. Verifies that the
// synced protocol.mjs and the API contract used by background.js still match.
//
// Usage: node scripts/smoke-test.mjs [host]   (default: http://127.0.0.1:8080)
import assert from 'node:assert/strict';
import {
    buildApiUrl,
    createShortToken,
    decryptShortSecretMessage,
    deriveShortLink,
    encryptShortSecretMessage,
    getRandomString,
    normalizeOrigin,
    parseSecretLink,
    shortSaveSchemeVersion,
} from '../protocol.mjs';

const origin = normalizeOrigin(process.argv[2] || 'http://127.0.0.1:8080');
const secret = `smoke-test ${getRandomString(8)}`;

const token = createShortToken(60);
const {encryptedMessage, readTokenHash, id} = await encryptShortSecretMessage(secret, token);

const saveResponse = await fetch(buildApiUrl(origin, 'saveSecret'), {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
        secretMessage: encryptedMessage,
        readTokenHash,
        id,
        v: shortSaveSchemeVersion,
        duration: 60,
    }),
});
assert.equal(saveResponse.ok, true, `saveSecret failed with ${saveResponse.status}`);
const saved = await saveResponse.json();
assert.equal(saved.status, 'ok');
assert.equal(saved.newId, id);

const link = `${origin}/v/#${token}`;
const parsed = parseSecretLink(link);
assert.equal(parsed.token, token);

const {id: linkId, readToken} = await deriveShortLink(parsed.token);
assert.equal(linkId, id);

const getResponse = await fetch(buildApiUrl(parsed.origin, 'get'), {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({id: linkId, hashedKey: readToken}),
});
assert.equal(getResponse.ok, true, `get failed with ${getResponse.status}`);
const fetched = await getResponse.json();
assert.equal(fetched.status, 'ok');

const decrypted = await decryptShortSecretMessage(fetched.cryptedMessage, parsed.token);
assert.equal(decrypted, secret);

console.log(`ok — round-tripped via ${origin}: ${link}`);
