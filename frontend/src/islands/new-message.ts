import {loadSecretLinkCreator} from '../lib/util.js';
import {showLinkReady} from './show-link-ready.js';

const extNews = document.querySelector<HTMLElement>('[data-ext-news]');
const ua = navigator.userAgent;
if (extNews && /Chrome\//.test(ua) && !/Android|Mobi|iPhone|iPad|iPod|OPR|YaBrowser|SamsungBrowser/i.test(ua)) {
    extNews.hidden = false;
    document.querySelector<HTMLElement>('[data-request-news]')!.hidden = true;
    extNews.querySelector('a')!.addEventListener('click', () => {
        fetch('/pv?e=ext-news', {keepalive: true, credentials: 'omit'}).catch(() => {});
    });
}

const form = document.querySelector<HTMLFormElement>('#new-message-form');
if (form) {
    const textarea = form.querySelector<HTMLTextAreaElement>('#secretMessage')!;
    const keyInput = form.querySelector<HTMLInputElement>('#secretKey')!;
    const durationSelect = form.querySelector<HTMLSelectElement>('#duration')!;
    const viewsSelect = form.querySelector<HTMLSelectElement>('#views')!;
    const submitBtn = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const passphraseAddBtn = form.querySelector<HTMLButtonElement>('[data-passphrase-add]')!;
    const passphraseField = form.querySelector<HTMLElement>('[data-passphrase-field]')!;
    const labelEl = submitBtn.querySelector<HTMLElement>('.btn-label')!;
    const kbdHint = submitBtn.querySelector<HTMLElement>('[data-shortcut-hint]')!;
    const errorEl = form.querySelector<HTMLElement>('[data-message-error]')!;
    const defaultLabel = labelEl.textContent ?? 'Create one-time link';
    const busyLabel = form.dataset.busyLabel ?? 'Encrypting...';

    const setError = (msg: string) => {
        errorEl.textContent = msg;
        errorEl.toggleAttribute('hidden', !msg);
    };

    const resetPassphrase = () => {
        keyInput.value = '';
        passphraseField.toggleAttribute('hidden', true);
        passphraseAddBtn.toggleAttribute('hidden', false);
        passphraseAddBtn.setAttribute('aria-expanded', 'false');
    };

    let hintShown = false;
    const showShortcutHint = () => {
        if (hintShown || !window.matchMedia('(pointer: fine)').matches) return;
        hintShown = true;
        const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
        kbdHint.textContent = isMac ? '⌘↵' : 'Ctrl+↵';
        kbdHint.hidden = false;
        submitBtn.title = `${isMac ? '⌘' : 'Ctrl'}+Enter`;
    };

    const updateSubmitState = (isLoading = false) => {
        submitBtn.disabled = isLoading || textarea.value.length === 0;
        labelEl.textContent = isLoading ? busyLabel : defaultLabel;
        if (!submitBtn.disabled) showShortcutHint();
    };

    textarea.addEventListener('input', () => {
        setError('');
        updateSubmitState(false);
    });
    passphraseAddBtn.addEventListener('click', () => {
        passphraseAddBtn.toggleAttribute('hidden', true);
        passphraseAddBtn.setAttribute('aria-expanded', 'true');
        passphraseField.toggleAttribute('hidden', false);
        keyInput.focus();
    });
    updateSubmitState(false);

    form.addEventListener('keydown', (event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            if (submitBtn.disabled) return;
            form.requestSubmit(submitBtn);
        }
    });

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (textarea.value.length === 0) return;
        setError('');
        updateSubmitState(true);
        const durationSeconds = Number(durationSelect.value);
        const selectedViews = Number(viewsSelect.value);
        try {
            const {createSecretLink} = await loadSecretLinkCreator();
            const {link} = await createSecretLink(textarea.value, {
                secretKey: keyInput.value,
                durationSeconds,
                views: selectedViews,
            });
            if (link) {
                await showLinkReady(form, link, () => {
                    textarea.value = '';
                    resetPassphrase();
                    updateSubmitState(false);
                    textarea.focus();
                }, {uses: selectedViews, durationLabel: durationSelect.selectedOptions[0].text});
                return;
            }
        } catch (error) {
            setError((error as {saveStatus?: string}).saveStatus === 'clock'
                ? form.dataset.clockError ?? 'Your device clock seems off. Fix it and try again.'
                : form.dataset.error ?? 'Could not create the link. Please try again.');
        }
        updateSubmitState(false);
    });
}
