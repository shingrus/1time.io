// Older Node runtimes don't expose globalThis.crypto; protocol.js needs it.
globalThis.crypto ??= require('node:crypto').webcrypto;

const {
    createShortToken,
    encryptShortSecretMessage,
    shortSaveSchemeVersion,
} = require('../lib/protocol.js');

const ORIGIN = process.env.ONETIME_ORIGIN || 'https://1time.io';

const failures = {
    clock: ['Your Zapier clock seems off, try again later', 'ClockSkew'],
    exists: ['1time could not create the link, try again', 'IdTaken'],
    error: [
        'The server refused the save. It may be too large, or the server, if self-hosted, does not support short links yet.',
        'SaveRefused',
    ],
};

// Mirrors frontend/src/lib/createSecretLink.js, with z.request in place of fetch.
// Encryption happens here (on Zapier), so the 1time server only ever receives
// ciphertext, the derived id and SHA-256 of the read token. The token stays in the URL fragment.
const perform = async (z, bundle) => {
    const {secret, passphrase, duration_days} = bundle.inputData;

    const duration = Number(duration_days || 1) * 86400; // API expects seconds
    const token = createShortToken(duration);
    const {encryptedMessage, readTokenHash, id} = await encryptShortSecretMessage(secret, token, passphrase || '');

    const response = await z.request({
        url: `${ORIGIN}/api/saveSecret?src=zap`,
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: {
            secretMessage: encryptedMessage,
            readTokenHash,
            id,
            v: shortSaveSchemeVersion,
            duration,
        },
    });

    const data = response.data;
    if (!data || data.status !== 'ok' || data.newId !== id) {
        const [message, code] = failures[data && data.status] || ['1time failed to store the secret', 'SaveFailed'];
        throw new z.errors.Error(message, code, 502);
    }

    return {
        link: `${ORIGIN}/v/#${token}`,
        id,
    };
};

module.exports = {
    key: 'create_one_time_link',
    noun: 'One-Time Link',
    display: {
        label: 'Create One-Time Link',
        description:
            'Encrypt text and get a self-destructing one-time link. Note: the secret is ' +
            'encrypted on Zapier’s servers, so this is NOT end-to-end zero-knowledge ' +
            '(unlike the 1time website, browser extension, or CLI).',
    },
    operation: {
        inputFields: [
            {
                key: 'secret',
                label: 'Secret',
                type: 'text',
                required: true,
                helpText: 'The sensitive text to share exactly once.',
            },
            {
                key: 'passphrase',
                label: 'Extra passphrase',
                type: 'string',
                required: false,
                helpText: 'Optional. The recipient must also know this to decrypt the secret.',
            },
            {
                key: 'duration_days',
                label: 'Expire after',
                type: 'integer',
                required: false,
                default: '1',
                choices: {1: '1 day', 3: '3 days', 7: '7 days', 30: '30 days'},
            },
        ],
        perform,
        sample: {link: 'https://1time.io/v/#xxxxxxxxxxxxxxxxxxxxxxAB', id: 'ABxxxxxxxxxxxxxxxxxxxxxx'},
        outputFields: [
            {key: 'link', label: 'One-Time Link'},
            {key: 'id', label: 'Secret ID'},
        ],
    },
};
