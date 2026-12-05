/**
 * File encryption/decryption protocol for 1time.io
 *
 * File blob format (before encryption):
 *   [4 bytes: metadata JSON length (big-endian uint32)]
 *   [N bytes: metadata JSON {"name":"file.pdf","type":"application/pdf","size":1234}]
 *   [remaining bytes: raw file content]
 *
 * After encryption: standard AES-256-GCM blob (same as text secrets)
 */

import {decryptSecretBytes, encryptSecretBytes, getRandomString} from './protocol.mjs';
import {Constants} from './util';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Pack file + metadata into a single Uint8Array
 */
export async function packFile(file) {
    const meta = JSON.stringify({
        name: file.name,
        type: file.type || 'application/octet-stream',
        size: file.size,
    });
    const metaBytes = textEncoder.encode(meta);
    const metaLen = metaBytes.length;
    const contentStart = 4 + metaLen;

    const packed = new Uint8Array(contentStart + file.size);
    // 4-byte big-endian length prefix
    packed[0] = (metaLen >> 24) & 0xff;
    packed[1] = (metaLen >> 16) & 0xff;
    packed[2] = (metaLen >> 8) & 0xff;
    packed[3] = metaLen & 0xff;
    packed.set(metaBytes, 4);

    let offset = contentStart;
    const reader = file.stream().getReader();
    for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        if (offset + value.length > packed.length) {
            throw new Error('File changed while it was being read');
        }
        packed.set(value, offset);
        offset += value.length;
    }
    if (offset !== packed.length) {
        throw new Error('File changed while it was being read');
    }

    return packed;
}

/**
 * Unpack metadata + file from a decrypted ArrayBuffer
 * Returns { meta: {name, type, size}, fileBytes: Uint8Array }
 */
export function unpackFile(decryptedBuffer) {
    const decryptedBytes = decryptedBuffer instanceof Uint8Array
        ? decryptedBuffer
        : new Uint8Array(decryptedBuffer);
    if (decryptedBytes.byteLength < 4) {
        throw new Error('Encrypted file payload is truncated');
    }

    const view = new DataView(
        decryptedBytes.buffer,
        decryptedBytes.byteOffset,
        decryptedBytes.byteLength,
    );
    const metaLen = view.getUint32(0);
    const metaEnd = 4 + metaLen;
    if (metaEnd > decryptedBytes.byteLength) {
        throw new Error('Encrypted file metadata is invalid');
    }

    const metaBytes = decryptedBytes.subarray(4, metaEnd);
    const meta = JSON.parse(textDecoder.decode(metaBytes));
    const fileBytes = decryptedBytes.subarray(metaEnd);

    return {meta, fileBytes};
}

/**
 * Encrypt a file: pack metadata + content, then AES-256-GCM encrypt.
 *
 * Returns { encryptedBytes: Uint8Array, readTokenHash: string, randomKey: string }.
 * Deliberately does NOT return the read token: uploads carry only its SHA-256,
 * so nothing that observes a save request can read or destroy the file. The
 * recipient re-derives the token from the link when downloading.
 */
export async function encryptFile(file, secretKey) {
    const packed = await packFile(file);

    const randomKey = getRandomString(Constants.randomKeyLen);
    const fullSecretKey = (secretKey || '') + randomKey;
    const {encryptedBytes, readTokenHash} = await encryptSecretBytes(packed, fullSecretKey);

    return {encryptedBytes, readTokenHash, randomKey};
}

/**
 * Decrypt a file: AES-256-GCM decrypt, then unpack metadata + content
 * Returns { meta: {name, type, size}, fileBytes: Uint8Array }
 */
export async function decryptFile(encryptedBytes, fullSecretKey, salt) {
    const decryptedBytes = await decryptSecretBytes(encryptedBytes, fullSecretKey, salt);
    return unpackFile(decryptedBytes);
}

/**
 * Hold decrypted bytes in one Blob behind an object URL. The caller revokes it.
 */
export function createFileUrl(meta, fileBytes) {
    return URL.createObjectURL(new Blob([fileBytes], {type: meta.type}));
}

/**
 * Trigger a browser download of an object URL.
 * Never revoke the URL right after: iOS Safari starts the download asynchronously.
 */
export function saveFileUrl(url, name) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
}
