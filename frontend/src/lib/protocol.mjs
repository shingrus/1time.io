export const ProtocolConstants = {
    randomKeyLen: 20,
    storageIdLen: 22,
    defaultDuration: 1,
    defaultHost: '1time.io',
    hkdfSalt: 'onetimelink:v2',
    hkdfEncryptInfo: 'encrypt',
    hkdfAuthInfo: 'auth',
    // Save-request scheme. v3 uploads SHA-256(readToken) instead of readToken.
    // Reads are identical in both schemes, so a client that predates v3 can
    // still open a v3 link; only the save path is version-aware.
    saveSchemeVersion: 3,
};

export const shortHkdfSalt = 'onetimelink:v4';
export const shortSaveSchemeVersion = 4;
const shortKeyLen = 22;
const shortTokenLen = 24;
const shortLinkWindowDays = 33;

const dayMs = 86400000;
const expiryDays = 3968;
const expiryLowBase = 62;

const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const randomCharLimit = 256 - (256 % chars.length);

function requireWebCrypto() {
    if (!globalThis.crypto?.subtle || !globalThis.crypto?.getRandomValues) {
        throw new Error('Web Crypto API is unavailable');
    }

    return globalThis.crypto;
}

function bytesToHex(bytes) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes) {
    if (typeof btoa === 'function') {
        let binary = '';

        for (let i = 0; i < bytes.length; i += 0x8000) {
            const chunk = bytes.subarray(i, i + 0x8000);
            binary += String.fromCharCode(...chunk);
        }

        return btoa(binary);
    }

    return globalThis.Buffer.from(bytes).toString('base64');
}

function base64ToBytes(base64) {
    if (typeof atob === 'function') {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);

        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }

        return bytes;
    }

    return new Uint8Array(globalThis.Buffer.from(base64, 'base64'));
}

export function toBase64Url(bytes) {
    return bytesToBase64(bytes)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

function fromBase64Url(base64Url) {
    const padding = (4 - (base64Url.length % 4)) % 4;
    const base64 = base64Url
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        + '='.repeat(padding);

    return base64ToBytes(base64);
}

function toUint8Array(data) {
    if (data instanceof Uint8Array) {
        return data;
    }

    if (data instanceof ArrayBuffer) {
        return new Uint8Array(data);
    }

    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }

    throw new Error('Binary payload must be an ArrayBuffer or Uint8Array');
}

async function deriveHkdfBaseKey(fullSecretKey) {
    const crypto = requireWebCrypto();

    return crypto.subtle.importKey(
        'raw',
        textEncoder.encode(fullSecretKey),
        'HKDF',
        false,
        ['deriveBits', 'deriveKey'],
    );
}

function getHkdfParams(info, salt = ProtocolConstants.hkdfSalt) {
    return {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: textEncoder.encode(salt),
        info: textEncoder.encode(info),
    };
}

async function deriveSecretKey(fullSecretKey, salt) {
    const crypto = requireWebCrypto();
    const baseKey = await deriveHkdfBaseKey(fullSecretKey);

    return crypto.subtle.deriveKey(
        getHkdfParams(ProtocolConstants.hkdfEncryptInfo, salt),
        baseKey,
        {name: 'AES-GCM', length: 256},
        false,
        ['encrypt', 'decrypt'],
    );
}

async function deriveAuthToken(fullSecretKey, salt) {
    const crypto = requireWebCrypto();
    const baseKey = await deriveHkdfBaseKey(fullSecretKey);
    const authBits = await crypto.subtle.deriveBits(
        getHkdfParams(ProtocolConstants.hkdfAuthInfo, salt),
        baseKey,
        256,
    );

    return bytesToHex(new Uint8Array(authBits));
}

// SHA-256 of the read token, as a v3 server stores it.
//
// Digests the token's 64-character HEX STRING, not the 32 bytes it encodes.
// backend/storage.go tokenMatchesStored hashes the same representation; the two
// must change together or not at all.
export async function hashReadToken(readToken) {
    const crypto = requireWebCrypto();
    const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(readToken));

    return bytesToHex(new Uint8Array(digest));
}

function isLoopbackHostname(hostname) {
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

export function normalizeOrigin(hostOrOrigin = ProtocolConstants.defaultHost) {
    const trimmed = String(hostOrOrigin || '').trim();
    if (!trimmed) {
        throw new Error('Host is required');
    }

    const withScheme = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error(`Unsupported protocol: ${parsed.protocol}`);
    }

    if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) {
        throw new Error('HTTP is only allowed for loopback hosts');
    }

    return `${parsed.protocol}//${parsed.host}`;
}

export function buildApiUrl(origin, path) {
    const normalizedPath = String(path || '').replace(/^\/+/, '');
    return `${normalizeOrigin(origin)}/api/${normalizedPath}`;
}

export function getRandomString(stringLen) {
    const crypto = requireWebCrypto();
    const randomBytes = new Uint8Array(Math.max(16, stringLen * 2));
    let randomString = '';

    while (randomString.length < stringLen) {
        crypto.getRandomValues(randomBytes);

        for (const byte of randomBytes) {
            if (byte >= randomCharLimit) {
                continue;
            }

            randomString += chars[byte % chars.length];
            if (randomString.length === stringLen) {
                break;
            }
        }
    }

    return randomString;
}

export async function encryptSecretBytes(secretBytes, fullSecretKey, salt) {
    const crypto = requireWebCrypto();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encryptKey = await deriveSecretKey(fullSecretKey, salt);
    const encryptedBuffer = await crypto.subtle.encrypt(
        {name: 'AES-GCM', iv},
        encryptKey,
        toUint8Array(secretBytes),
    );
    const encryptedBytes = new Uint8Array(iv.length + encryptedBuffer.byteLength);
    encryptedBytes.set(iv);
    encryptedBytes.set(new Uint8Array(encryptedBuffer), iv.length);

    // Derived once and returned in both forms callers need: hashedKey is the
    // read token a reader presents, readTokenHash is what a v3 sender uploads.
    const readToken = await deriveAuthToken(fullSecretKey, salt);

    return {
        encryptedBytes,
        hashedKey: readToken,
        readTokenHash: await hashReadToken(readToken),
    };
}

export async function hashSecretKey(fullSecretKey, salt) {
    return deriveAuthToken(fullSecretKey, salt);
}

export async function decryptSecretBytes(encryptedPayload, fullSecretKey, salt) {
    const crypto = requireWebCrypto();
    const encryptedBytes = toUint8Array(encryptedPayload);
    if (encryptedBytes.length <= 12) {
        throw new Error('Unsupported encrypted payload format');
    }

    const decryptKey = await deriveSecretKey(fullSecretKey, salt);
    const decryptedBuffer = await crypto.subtle.decrypt(
        {name: 'AES-GCM', iv: encryptedBytes.slice(0, 12)},
        decryptKey,
        encryptedBytes.slice(12),
    );

    return new Uint8Array(decryptedBuffer);
}

export async function encryptSecretMessage(secretMessage, fullSecretKey, salt) {
    const {encryptedBytes, hashedKey, readTokenHash} = await encryptSecretBytes(textEncoder.encode(secretMessage), fullSecretKey, salt);

    return {
        encryptedMessage: `${toBase64Url(encryptedBytes.slice(0, 12))}.${toBase64Url(encryptedBytes.slice(12))}`,
        hashedKey,
        readTokenHash,
    };
}

export async function decryptSecretMessage(cryptedMessage, fullSecretKey, salt) {
    const [encodedIv, encodedMessage] = cryptedMessage.split('.');

    if (!encodedIv || !encodedMessage) {
        throw new Error('Unsupported encrypted message format');
    }

    const iv = fromBase64Url(encodedIv);
    const encryptedMessage = fromBase64Url(encodedMessage);
    const encryptedBytes = new Uint8Array(iv.length + encryptedMessage.length);
    encryptedBytes.set(iv);
    encryptedBytes.set(encryptedMessage, iv.length);
    const decryptedBytes = await decryptSecretBytes(encryptedBytes, fullSecretKey, salt);

    return textDecoder.decode(decryptedBytes);
}

export function buildSecretLink(origin, randomString, newId) {
    return `${normalizeOrigin(origin)}/v/#${randomString}${newId}`;
}

export function expiryCode(now, durationSeconds) {
    const day = Math.ceil((now + durationSeconds * 1000) / dayMs) % expiryDays;
    return chars[Math.floor(day / expiryLowBase)] + chars[day % expiryLowBase];
}

function expiryDayOf(code) {
    const high = chars.indexOf(code[0]);
    const low = chars.indexOf(code[1]);
    return code.length !== 2 || high < 0 || low < 0 || low >= expiryLowBase ? -1 : high * expiryLowBase + low;
}

export function isExpiryCodeInWindow(code, windowDays, now = Date.now()) {
    const day = expiryDayOf(code);
    const distance = (((day - Math.floor(now / dayMs)) % expiryDays) + expiryDays) % expiryDays;

    return day >= 0 && (distance <= windowDays || distance === expiryDays - 1);
}

export function getLinkFormat(token) {
    const s = String(token ?? '');
    if (!/^[A-Za-z0-9_-]+$/.test(s)) {
        return null;
    }
    if (s.length === ProtocolConstants.randomKeyLen + ProtocolConstants.storageIdLen) {
        return 'legacy';
    }

    return s.length === shortTokenLen && expiryDayOf(s.slice(-2)) >= 0 ? 'short' : null;
}

export function isValidLinkToken(token) {
    return getLinkFormat(token) !== null;
}

export function isShortLinkInWindow(token, now) {
    return isExpiryCodeInWindow(token.slice(-2), shortLinkWindowDays, now);
}

export function createShortToken(durationSeconds, now = Date.now()) {
    return getRandomString(shortKeyLen) + expiryCode(now, durationSeconds);
}

// The id ignores the passphrase, so a wrong passphrase still finds the secret and gets "wrong key".
export async function deriveShortLink(token, passphrase = '') {
    const baseKey = await deriveHkdfBaseKey(token);
    const idBits = await requireWebCrypto().subtle.deriveBits(getHkdfParams('id', shortHkdfSalt), baseKey, 128);

    return {
        id: token.slice(-2) + toBase64Url(new Uint8Array(idBits)),
        readToken: await hashSecretKey(token + passphrase, shortHkdfSalt),
    };
}

export async function encryptShortSecretBytes(secretBytes, token, passphrase = '') {
    const sealed = await encryptSecretBytes(secretBytes, token + passphrase, shortHkdfSalt);

    return {...sealed, id: (await deriveShortLink(token)).id};
}

export async function encryptShortSecretMessage(secretMessage, token, passphrase = '') {
    const sealed = await encryptSecretMessage(secretMessage, token + passphrase, shortHkdfSalt);

    return {...sealed, id: (await deriveShortLink(token)).id};
}

export function decryptShortSecretBytes(encryptedPayload, token, passphrase = '') {
    return decryptSecretBytes(encryptedPayload, token + passphrase, shortHkdfSalt);
}

export function decryptShortSecretMessage(cryptedMessage, token, passphrase = '') {
    return decryptSecretMessage(cryptedMessage, token + passphrase, shortHkdfSalt);
}

export function parseSecretLink(link, fallbackHost = ProtocolConstants.defaultHost) {
    const trimmed = String(link || '').trim();
    if (!trimmed) {
        throw new Error('Secret link is required');
    }

    let origin = normalizeOrigin(fallbackHost);
    let token = trimmed;

    if (trimmed.includes('://')) {
        const parsed = new URL(trimmed);
        origin = normalizeOrigin(`${parsed.protocol}//${parsed.host}`);
        if (parsed.hash && parsed.hash.length > 1) {
            token = parsed.hash.slice(1);
        } else if (parsed.pathname.startsWith('/v/') || parsed.pathname.startsWith('/f/')) {
            token = parsed.pathname.slice(3).replace(/\/$/, '');
        } else {
            throw new Error('Unsupported secret link format');
        }
    } else if (trimmed.startsWith('/v/') || trimmed.startsWith('/f/')) {
        token = trimmed.slice(3).replace(/\/$/, '');
    } else if (trimmed.startsWith('#')) {
        token = trimmed.slice(1);
    }

    const format = getLinkFormat(token);
    if (!format) {
        throw new Error('Invalid secret link');
    }

    if (format === 'short') {
        return {origin, token, format};
    }

    return {
        origin,
        token,
        format,
        randomKey: token.slice(0, ProtocolConstants.randomKeyLen),
        id: token.slice(ProtocolConstants.randomKeyLen),
    };
}
