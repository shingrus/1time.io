import {ProtocolConstants, decryptSecretMessage, hashReadToken, hashSecretKey} from './protocol.mjs';

const SECONDS_PER_DAY = 86400;

export var Constants = {
    ...ProtocolConstants,
    isDebug: import.meta.env.DEV,
    apiBaseUrl: import.meta.env.PUBLIC_API_URL || '/api/',
    maxFileSizeBytes: 250 * 1024 * 1024 - 64 * 1024,
    // Web form preselect only; the API/CLI default stays ProtocolConstants.defaultDuration.
    defaultDurationSeconds: 5 * SECONDS_PER_DAY,
};

export const SHARE_DURATION_OPTIONS = [
    {value: 3600, label: '1 hour'},
    {value: 86400, label: '1 day'},
    {value: 259200, label: '3 days'},
    {value: 432000, label: '5 days'},
    {value: 604800, label: '7 days'},
    {value: 2592000, label: '30 days'},
];

export function formatRemaining(seconds) {
    const unit = (count, label) => `${count} ${label}${count === 1 ? '' : 's'}`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 1) return 'less than a minute';
    if (minutes < 60) return unit(minutes, 'minute');
    const hours = Math.round(minutes / 60);
    if (hours < 24) return unit(hours, 'hour');
    return unit(Math.round(hours / 24), 'day');
}

export {decryptSecretMessage, hashSecretKey};

export async function createBurnToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const burnToken = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return {burnToken, burnTokenHash: await hashReadToken(burnToken)};
}

export const loadSecretLinkCreator = () => import('./createSecretLink.js');

export async function postJson(path, payload) {
    const response = await fetch(`${Constants.apiBaseUrl}${path}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
    });

    if (!response.ok) {
        const error = new Error(`Request failed with status ${response.status}`);
        error.status = response.status;
        // Expose the parsed body so callers can distinguish a response our
        // backend produced from one injected by a proxy/CDN. Only our backend
        // sends {"status":"retry"}, which is the sole safe signal that a
        // destructive request did NOT consume anything.
        error.body = await response.json().catch(() => null);
        throw error;
    }

    return response.json();
}

export async function copyTextToClipboard(text) {
    if (!text) {
        return false;
    }

    if (navigator.clipboard?.writeText) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (error) {}
    }

    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.setAttribute('readonly', '');
    textArea.style.position = 'absolute';
    textArea.style.left = '-9999px';

    const previousFocus = document.activeElement;
    document.body.appendChild(textArea);
    textArea.select();
    textArea.setSelectionRange(0, text.length);

    let copied = false;
    try {
        copied = document.execCommand('copy');
    } catch (error) {}

    document.body.removeChild(textArea);
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({preventScroll: true});
    return copied;
}
