/**
 * Browser-local list for My Secrets.
 * Stores id, kind, view allowance, timestamps and, for links created here, the
 * burn token; never plaintext, keys, passphrases or human labels. The burn
 * token can only delete the secret: it cannot fetch or decrypt it.
 * Expired entries are pruned locally before status checks.
 */
const STORAGE_KEY = '1time.secretsList.v1';
const MAX_ENTRIES = 128;

/**
 * @typedef {Object} SecretEntry
 * @property {string} id          Server storage id (locates the secret).
 * @property {'message'|'file'} kind
 * @property {number} [views]     View allowance chosen at send time; absent on
 *                                entries written before this was recorded.
 * @property {number} createdAt   ms epoch.
 * @property {number} expiresAt   ms epoch.
 * @property {string} [burnToken] Random sender-only token that burns the secret; reads nothing.
 *                                Absent on entries written before burning existed.
 * @property {boolean} [burned]   The sender burned it from this browser.
 */

function readRaw() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function saveSecrets(list) {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch {
        // Quota exceeded / private mode / disabled storage — list is best-effort.
    }
}

/**
 * Live (unexpired) entries, newest last. Also persists the pruned list.
 *
 * @returns {SecretEntry[]}
 */
export function loadSecrets() {
    const now = Date.now();
    const all = readRaw();
    const live = all.filter((e) => e && typeof e.expiresAt === 'number' && e.expiresAt > now);
    if (typeof localStorage !== 'undefined' && live.length !== all.length) {
        saveSecrets(live);
    }
    return live;
}

/**
 * Forget a single local record. Does not touch the server-side secret.
 *
 * @param {string} id
 */
export function removeSecret(id) {
    if (!id || typeof localStorage === 'undefined') return;
    saveSecrets(readRaw().filter((e) => e && e.id !== id));
}

export function finishSecret(id, burned = false) {
    if (!id || typeof localStorage === 'undefined') return;
    saveSecrets(readRaw().map((e) => {
        if (!e || e.id !== id) return e;
        const {burnToken, ...rest} = e;
        return burned ? {...rest, burned: true} : rest;
    }));
}

/**
 * Record a freshly created secret. Best-effort and never throws.
 *
 * @param {{id: string, kind?: 'message'|'file', durationSeconds?: number, views?: number, burnToken?: string}} params
 */
export function recordSecret({id, kind = 'message', durationSeconds = 86400, views = 1, burnToken}) {
    if (!id || typeof localStorage === 'undefined') return;

    const createdAt = Date.now();
    const entry = {
        id,
        kind,
        views,
        createdAt,
        expiresAt: createdAt + durationSeconds * 1000,
        ...(burnToken && {burnToken}),
    };

    const list = loadSecrets().filter((e) => e && e.id !== id);
    list.push(entry);
    saveSecrets(list.length > MAX_ENTRIES ? list.slice(list.length - MAX_ENTRIES) : list);
}

export const API_BASE = import.meta.env?.PUBLIC_API_URL || '/api/';

const STATUS_TIMEOUT_MS = 10000;

/**
 * Which ids still exist on the server, plus the request ids still waiting for
 * an answer (undefined when the backend predates `pending`), or null when the
 * check failed.
 *
 * @param {string[]} ids
 * @returns {Promise<{secrets: Record<string, boolean>, pending?: string[]} | null>}
 */
export async function fetchStatusReport(ids) {
    if (!ids.length) return {secrets: {}};
    try {
        const res = await fetch(`${API_BASE}secretStatus`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ids}),
            signal: AbortSignal.timeout?.(STATUS_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const data = await res.json();
        if (data.status !== 'ok' || !data.secrets) return null;
        return {secrets: data.secrets, pending: Array.isArray(data.pending) ? data.pending : undefined};
    } catch {
        return null;
    }
}

export async function burnSecret({id, kind, burnToken}) {
    // Only the backend's own 503 {"status":"retry"} proves nothing was deleted.
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await fetch(`${API_BASE}burn`, {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({id, burnToken, kind}),
                signal: AbortSignal.timeout?.(STATUS_TIMEOUT_MS),
            });
            const data = await res.json();
            if (res.status === 400 && typeof data?.status !== 'string') return 'unsupported';
            const status = typeof data.status === 'string' ? data.status : 'error';
            if (status !== 'retry' || res.status !== 503) return status === 'retry' ? 'error' : status;
        } catch {
            return 'error';
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return 'error';
}

/**
 * Which ids still exist on the server, or null when the check failed.
 *
 * @param {string[]} ids
 * @returns {Promise<Record<string, boolean> | null>}
 */
export async function fetchSecretStatuses(ids) {
    return (await fetchStatusReport(ids))?.secrets ?? null;
}
