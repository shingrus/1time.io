import {fetchSecretStatuses, loadSecrets, removeSecret} from '../lib/mySecrets.js';
import {nameForId} from '../lib/secretName.js';
import {mountRequests} from './my-requests.ts';
import {REQUEST_KEY_PREFIX, loadRequestEntries} from '../lib/requestStore.js';

type Kind = 'message' | 'file';
interface Entry {
    id: string;
    kind: Kind;
    views?: number;
    createdAt: number;
    expiresAt: number;
}

type Status = 'checking' | 'unread' | 'available' | 'consumed' | 'used' | 'unknown';

const STATUS_META: Record<Status, {label: string; cls: string}> = {
    checking: {label: 'Checking…', cls: 'is-muted'},
    unread: {label: 'Unread', cls: 'is-unread'},
    available: {label: 'Available', cls: 'is-unread'},
    consumed: {label: 'Consumed', cls: 'is-consumed'},
    used: {label: 'All views used', cls: 'is-consumed'},
    unknown: {label: 'Unknown', cls: 'is-muted'},
};

// A single-view secret flips exists->gone the moment it is read, so the page is
// only truthful if it re-checks. Per session (load, Refresh, tab visible again):
// every 30s for 10 min, every 2 min until 60 min, then paused. Hidden tab = no timer.
const REFRESH_MS = 30_000;
const SLOW_AFTER_MS = 10 * 60_000;
const SLOW_REFRESH_MS = 120_000;
const PAUSE_AFTER_MS = 60 * 60_000;

function relTime(ms: number): string {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    const m = Math.round(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
}

function applyStatus(el: HTMLElement, status: Status): void {
    const meta = STATUS_META[status];
    el.className = `my-secrets-status ${meta.cls}`;
    el.textContent = meta.label;
}

// exists=true  → still stored. Unopened only for a single-view secret; with a
//                larger allowance it means at least one view remains, and the
//                keyless status API cannot say how many were used.
// exists=false → gone before local expiry; usually read/downloaded, but the API
//                only proves it is no longer available.
function classify(exists: boolean | undefined, views: number): Status {
    const multi = views > 1;
    if (exists === true) return multi ? 'available' : 'unread';
    if (exists === false) return multi ? 'used' : 'consumed';
    return 'unknown';
}

function renderRow(e: Entry): {li: HTMLLIElement; statusEl: HTMLElement} {
    const li = document.createElement('li');
    li.className = 'my-secrets-item';

    const main = document.createElement('div');
    main.className = 'my-secrets-item-main';

    const name = document.createElement('span');
    name.className = 'my-secrets-item-name';
    name.textContent = nameForId(e.id) || 'unknown secret';

    const meta = document.createElement('span');
    meta.className = 'my-secrets-item-meta';
    meta.textContent = `${e.kind === 'file' ? 'File' : 'Message'} · created ${relTime(e.createdAt)}`;

    main.append(name, meta);

    const statusEl = document.createElement('span');
    applyStatus(statusEl, 'checking');

    li.append(main, statusEl);
    return {li, statusEl};
}

async function updateStatuses(
    polled: Entry[],
    statusEls: Map<string, HTMLElement>,
    finalIds: Set<string>,
): Promise<void> {
    const secrets = await fetchSecretStatuses(polled.map((e) => e.id));
    for (const e of polled) {
        const el = statusEls.get(e.id);
        if (!el) continue;
        const exists = secrets ? secrets[e.id] : undefined;
        const status = classify(exists, typeof e.views === 'number' ? e.views : 1);
        applyStatus(el, status);
        if (status === 'consumed' || status === 'used') finalIds.add(e.id);
    }
}

const listEl = document.querySelector<HTMLUListElement>('[data-my-secrets-list]');
const emptyEl = document.querySelector<HTMLElement>('[data-my-secrets-empty]');
const loadingEl = document.querySelector<HTMLElement>('[data-my-secrets-loading]');
const createBtn = document.querySelector<HTMLElement>('[data-my-secrets-create]');

// The empty state carries its own "Create" button, so hide the header one when
// there's nothing to show and avoid a duplicate call-to-action.
const showEmpty = () => {
    emptyEl!.hidden = false;
    if (createBtn) createBtn.hidden = true;
};

if (listEl && emptyEl) {
    const entries = (loadSecrets() as Entry[]).slice().reverse(); // newest first
    loadingEl?.remove();

    let requestsActive = false;
    const secretsHeading = document.querySelector<HTMLElement>('[data-my-secrets-heading]');
    const showSecretsHeading = () => {
        if (secretsHeading) secretsHeading.hidden = !requestsActive || !entries.length;
    };
    const secretsGone = () => {
        showSecretsHeading();
        if (!requestsActive) showEmpty();
    };

    if (import.meta.env.PUBLIC_SELF_HOSTED !== 'true') {
        let syncRequests: (() => void) | undefined;
        const showRequests = () => {
            requestsActive = true;
            showSecretsHeading();
            emptyEl.hidden = true;
            if (createBtn) createBtn.hidden = false;
            if (syncRequests) {
                syncRequests();
                return;
            }
            syncRequests = mountRequests(() => {
                requestsActive = false;
                showSecretsHeading();
                if (!entries.length) showEmpty();
            });
        };
        if (loadRequestEntries().length > 0) showRequests();
        window.addEventListener('storage', (e) => {
            if (e.key?.startsWith(REQUEST_KEY_PREFIX) && e.key !== REQUEST_KEY_PREFIX && e.newValue && e.oldValue === null) showRequests();
        });
    }

    if (!entries.length) {
        secretsGone();
    } else {
        const statusEls = new Map<string, HTMLElement>();

        const refreshBtn = document.querySelector<HTMLButtonElement>('[data-my-secrets-refresh]');
        const refreshLabel = document.querySelector<HTMLElement>('[data-my-secrets-refresh-label]');

        let tick: number | undefined;
        let sessionStart = Date.now();
        const finalIds = new Set<string>();
        const intervalSeconds = () => (Date.now() - sessionStart < SLOW_AFTER_MS ? REFRESH_MS : SLOW_REFRESH_MS) / 1000;
        let remaining = intervalSeconds();
        let inFlight = false;

        const pollable = () => entries.filter((e) => !finalIds.has(e.id) && e.expiresAt > Date.now());

        const setLabel = (text: string) => {
            if (refreshLabel) refreshLabel.textContent = text;
        };

        const refresh = async () => {
            if (inFlight) return;
            if (!pollable().length) {
                stopTimer();
                setLabel('All secrets checked');
                return;
            }
            inFlight = true;
            if (refreshBtn) refreshBtn.disabled = true;
            setLabel('Checking…');
            try {
                await updateStatuses(pollable(), statusEls, finalIds);
            } finally {
                inFlight = false;
                if (refreshBtn) refreshBtn.disabled = false;
                if (pollable().length) {
                    remaining = intervalSeconds();
                    setLabel(`${remaining}s`);
                } else {
                    stopTimer();
                    setLabel('All secrets checked');
                }
            }
        };

        const stopTimer = () => {
            if (tick) clearInterval(tick);
            tick = undefined;
        };

        // setInterval rather than a self-scheduling timeout: a fixed 1s cadence keeps
        // the countdown honest even when a fetch overruns it.
        const startTimer = () => {
            stopTimer();
            tick = window.setInterval(() => {
                if (inFlight) return;
                if (Date.now() - sessionStart >= PAUSE_AFTER_MS) {
                    stopTimer();
                    setLabel('Auto-refresh paused · Refresh');
                    return;
                }
                remaining -= 1;
                if (remaining <= 0) {
                    void refresh();
                    return;
                }
                setLabel(`${remaining}s`);
            }, 1000);
        };

        // Forgetting the last row has to stop the poller too, or the timer keeps
        // posting the ids the user just asked us to forget.
        const teardown = () => {
            stopTimer();
            if (refreshBtn) refreshBtn.hidden = true;
            listEl.hidden = true;
            secretsGone();
        };

        const frag = document.createDocumentFragment();
        for (const e of entries) {
            const {li, statusEl} = renderRow(e);
            statusEls.set(e.id, statusEl);

            const removeBtn = document.createElement('button');
            removeBtn.type = 'button';
            removeBtn.className = 'my-secrets-remove';
            removeBtn.setAttribute('aria-label', `Forget ${nameForId(e.id) || 'this secret'}`);
            removeBtn.title = 'Forget';
            removeBtn.textContent = '×';
            removeBtn.addEventListener('click', () => {
                removeSecret(e.id);
                statusEls.delete(e.id);
                // Drop it from the polled set as well: statusEls alone only stops the
                // row being painted, it does not stop the id being sent.
                const at = entries.indexOf(e);
                if (at !== -1) entries.splice(at, 1);
                li.remove();
                if (!entries.length) teardown();
            });
            li.appendChild(removeBtn);

            frag.appendChild(li);
        }
        listEl.appendChild(frag);
        listEl.hidden = false;

        const restartSession = () => {
            sessionStart = Date.now();
            void refresh();
            if (pollable().length) startTimer();
        };

        if (refreshBtn) {
            refreshBtn.hidden = false;
            refreshBtn.addEventListener('click', restartSession);
        }

        // A hidden tab cannot be read, so polling it only burns battery and quota.
        // Coming back is exactly when the data is most likely stale.
        document.addEventListener('visibilitychange', () => {
            if (!entries.length) return;
            if (document.hidden) {
                stopTimer();
            } else {
                restartSession();
            }
        });

        restartSession();
    }
}
