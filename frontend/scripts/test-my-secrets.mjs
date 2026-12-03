import assert from 'node:assert/strict';
import test from 'node:test';

const store = new Map();
globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
};
const {burnSecret, finishSecret, loadSecrets, recordSecret} = await import('../src/lib/mySecrets.js');

const TOKEN = 'a'.repeat(64);
const entry = {id: 'x'.repeat(22), kind: 'message', burnToken: TOKEN};

function stubFetch(...answers) {
    const calls = [];
    globalThis.fetch = async (url, init) => {
        calls.push({url, body: JSON.parse(init.body)});
        const next = answers.shift();
        if (next instanceof Error) throw next;
        return {status: next.status ?? 200, json: async () => { if (next.raw) throw new SyntaxError('bad json'); return next.body; }};
    };
    return calls;
}

test('recordSecret stores the burn token only when given', () => {
    store.clear();
    recordSecret({id: 'a', burnToken: TOKEN});
    recordSecret({id: 'b'});
    const [a, b] = loadSecrets();
    assert.equal(a.burnToken, TOKEN);
    assert.equal('burnToken' in b, false);
});

test('finishSecret drops the token, keeps burned, touches no other entry', () => {
    store.clear();
    recordSecret({id: 'a', burnToken: TOKEN});
    recordSecret({id: 'b', burnToken: TOKEN});
    finishSecret('a');
    let [a, b] = loadSecrets();
    assert.equal('burnToken' in a, false);
    assert.equal(a.burned, undefined);
    assert.equal(b.burnToken, TOKEN);

    finishSecret('a', true);
    finishSecret('a');
    [a, b] = loadSecrets();
    assert.equal(a.burned, true);
    assert.equal(b.burnToken, TOKEN);

    finishSecret('b', true);
    assert.deepEqual([loadSecrets()[1].burned, 'burnToken' in loadSecrets()[1]], [true, false]);
});

test('burnSecret posts the token and passes the server status through', async () => {
    for (const status of ['ok', 'no message', 'wrong key']) {
        const calls = stubFetch({body: {status}});
        assert.equal(await burnSecret(entry), status);
        assert.deepEqual(calls[0].body, {id: entry.id, burnToken: TOKEN, kind: 'message'});
        assert.match(calls[0].url, /burn$/);
    }
});

test('burnSecret retries once on 503 retry and gives up on a second one', async () => {
    let calls = stubFetch({status: 503, body: {status: 'retry'}}, {body: {status: 'ok'}});
    assert.equal(await burnSecret(entry), 'ok');
    assert.equal(calls.length, 2);

    calls = stubFetch({status: 503, body: {status: 'retry'}}, {status: 503, body: {status: 'retry'}});
    assert.equal(await burnSecret(entry), 'error');
    assert.equal(calls.length, 2);
});

test('burnSecret tells a backend without the endpoint apart from failures', async () => {
    stubFetch({status: 400, body: {code: 400, description: 'Not implemented yet'}});
    assert.equal(await burnSecret(entry), 'unsupported');
    stubFetch({status: 403, raw: true});
    assert.equal(await burnSecret(entry), 'error');
    stubFetch({status: 429, body: {}});
    assert.equal(await burnSecret(entry), 'error');
    stubFetch(new Error('offline'));
    assert.equal(await burnSecret(entry), 'error');
});
