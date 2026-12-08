import {copyTextToClipboard, loadSecretLinkCreator} from '../lib/util.js';
import {CHARSETS, type CharsetKey, type CharsetOptions} from '../lib/generator-presets';
import {showLinkReady} from './show-link-ready.js';

interface InitialState {
    path: string;
    mode: 'password' | 'passphrase';
    length: number;
    options: CharsetOptions;
    wordCount: number;
}

type KeyFormat = 'alphanumeric' | 'hex' | 'base64' | 'base64url' | 'uuid';

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const HEX_ALPHABET = '0123456789abcdef';

let wordlistCache: string[] | null = null;
let wordlistPromise: Promise<string[]> | null = null;
function loadWordlist(): Promise<string[]> {
    if (wordlistCache) return Promise.resolve(wordlistCache);
    if (!wordlistPromise) {
        wordlistPromise = import('../lib/wordlist.js').then((m) => {
            wordlistCache = m.default as string[];
            return wordlistCache;
        });
    }
    return wordlistPromise;
}

function secureRandom(max: number): number {
    if (!Number.isInteger(max) || max <= 0) {
        throw new Error('Random upper bound must be a positive integer');
    }
    const arr = new Uint32Array(1);
    const limit = Math.floor(0x100000000 / max) * max;
    do {
        crypto.getRandomValues(arr);
    } while (arr[0]! >= limit);
    return arr[0]! % max;
}

function shuffleChars(chars: string[]): string {
    for (let i = chars.length - 1; i > 0; i--) {
        const j = secureRandom(i + 1);
        [chars[i], chars[j]] = [chars[j]!, chars[i]!];
    }
    return chars.join('');
}

function generatePassword(length: number, options: CharsetOptions): string {
    const selected = Object.entries(CHARSETS)
        .filter(([key]) => options[key as CharsetKey])
        .map(([, chars]) => chars);
    if (selected.length === 0) selected.push(CHARSETS.lowercase);

    const pool = selected.join('');
    const picked: string[] = selected.map((chars) => chars[secureRandom(chars.length)]!);
    while (picked.length < length) {
        picked.push(pool[secureRandom(pool.length)]!);
    }

    return shuffleChars(picked.slice(0, length));
}

const BASE64_UNUSED_TAIL_BITS = [0, 0, 4, 2];

function generateFromBits(length: number, bitsPerChar: number, alphabet: string, unusedTailBits = 0): string {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    bytes[length - 1]! &= 0xff << unusedTailBits;
    let out = '';
    for (const byte of bytes) out += alphabet[byte & ((1 << bitsPerChar) - 1)];
    return out;
}

function generateUuid(): string {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    const hex = Array.from(b, (x) => HEX_ALPHABET[x >> 4]! + HEX_ALPHABET[x & 15]!).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function generateKey(format: KeyFormat, length: number): string {
    if (format === 'hex') return generateFromBits(length, 4, HEX_ALPHABET);
    const unusedTailBits = BASE64_UNUSED_TAIL_BITS[length % 4]!;
    if (format === 'base64') {
        return generateFromBits(length, 6, BASE64_ALPHABET + '+/', unusedTailBits) + '='.repeat((4 - (length % 4)) % 4);
    }
    if (format === 'base64url') return generateFromBits(length, 6, BASE64_ALPHABET + '-_', unusedTailBits);
    return generateUuid();
}

function decodableLength(format: KeyFormat, length: number): number {
    if (format === 'hex') return length - (length % 2);
    if ((format === 'base64' || format === 'base64url') && length % 4 === 1) return length - 1;
    return length;
}

function keyEntropy(format: KeyFormat, length: number): number {
    if (format === 'hex') return length * 4;
    if (format === 'uuid') return 122;
    return length * 6 - BASE64_UNUSED_TAIL_BITS[length % 4]!;
}

function generatePassphrase(words: string[], count: number, sep: string, capitalize: boolean, includeNumber: boolean): string {
    const picked: string[] = [];
    for (let i = 0; i < count; i++) {
        let w = words[secureRandom(words.length)]!;
        if (capitalize) w = w.charAt(0).toUpperCase() + w.slice(1);
        picked.push(w);
    }
    let result = picked.join(sep);
    if (includeNumber) result += sep + secureRandom(1000);
    return result;
}

function estimatePasswordEntropy(length: number, options: CharsetOptions): number {
    let pool = 0;
    if (options.uppercase) pool += CHARSETS.uppercase.length;
    if (options.lowercase) pool += CHARSETS.lowercase.length;
    if (options.numbers) pool += CHARSETS.numbers.length;
    if (options.symbols) pool += CHARSETS.symbols.length;
    if (pool === 0) pool = CHARSETS.lowercase.length;
    return Math.floor(length * Math.log2(pool));
}

function estimatePassphraseEntropy(wordlistSize: number, count: number, hasNumber: boolean): number {
    if (wordlistSize <= 1 || count <= 0) return 0;
    const numberBits = hasNumber ? Math.log2(1000) : 0;
    return Math.floor(count * Math.log2(wordlistSize) + numberBits);
}

interface Strength {
    label: string;
    color: string;
    percent: number;
}

function getStrength(entropy: number): Strength {
    if (entropy < 40) return {label: 'Weak', color: 'var(--danger)', percent: 20};
    if (entropy < 60) return {label: 'Fair', color: 'var(--warning)', percent: 40};
    if (entropy < 80) return {label: 'Good', color: 'var(--success)', percent: 60};
    if (entropy < 120) return {label: 'Strong', color: '#047857', percent: 80};
    return {label: 'Very strong', color: '#065F46', percent: 100};
}

const root = document.getElementById('password-generator');
if (root) {
    const initial: InitialState = JSON.parse(root.dataset.initialState ?? '{}');

    let mode: 'password' | 'passphrase' = initial.mode;
    let length = initial.length;
    const options: CharsetOptions = {...initial.options};
    let wordCount = initial.wordCount;
    let format: KeyFormat = 'alphanumeric';
    let separator = '-';
    let capitalize = true;
    let includeNumber = true;
    let generated = '';
    let isSharing = false;
    let passphraseWordlistSize = 0;

    const outputEl = root.querySelector<HTMLElement>('[data-output]')!;
    const outputText = root.querySelector<HTMLElement>('[data-output-text]')!;
    const meter = root.querySelector<HTMLElement>('[data-meter]')!;
    const meterFill = root.querySelector<HTMLElement>('[data-meter-fill]')!;
    const meterLabel = root.querySelector<HTMLElement>('[data-meter-label]')!;
    const meterBits = root.querySelector<HTMLElement>('[data-meter-bits]')!;

    const regenerateBtn = root.querySelector<HTMLButtonElement>('[data-regenerate]')!;
    const shareBtn = root.querySelector<HTMLButtonElement>('[data-share]')!;
    const shareLabel = root.querySelector<HTMLElement>('[data-share-label]')!;

    const passwordOptions = root.querySelector<HTMLElement>('[data-password-options]')!;
    const passphraseOptions = root.querySelector<HTMLElement>('[data-passphrase-options]')!;
    const lengthInput = root.querySelector<HTMLInputElement>('[data-length]')!;
    const lengthDisplay = root.querySelector<HTMLElement>('[data-length-display]')!;
    const wordsSelect = root.querySelector<HTMLSelectElement>('[data-words]')!;
    const separatorSelect = root.querySelector<HTMLSelectElement>('[data-separator]')!;
    const capitalizeInput = root.querySelector<HTMLInputElement>('[data-capitalize]')!;
    const includeNumberInput = root.querySelector<HTMLInputElement>('[data-include-number]')!;
    const charsetInputs = Array.from(root.querySelectorAll<HTMLInputElement>('[data-charset]'));
    const formatSelect = root.querySelector<HTMLSelectElement>('[data-format]');
    const lengthRow = lengthInput.closest<HTMLElement>('.gen-option-row')!;
    const charsetBoxes = passwordOptions.querySelector<HTMLElement>('.gen-checkboxes')!;
    const modeTabs = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-mode-tab]'));

    const setMeter = (password: string) => {
        if (!password) {
            meter.toggleAttribute('hidden', true);
            return;
        }
        meter.toggleAttribute('hidden', false);
        const entropy = mode === 'password'
            ? (format === 'alphanumeric' ? estimatePasswordEntropy(length, options) : keyEntropy(format, length))
            : estimatePassphraseEntropy(passphraseWordlistSize, wordCount, includeNumber);
        const strength = getStrength(entropy);
        meterFill.style.width = `${strength.percent}%`;
        meterFill.style.background = strength.color;
        meterLabel.style.color = strength.color;
        meterLabel.textContent = strength.label;
        meterBits.textContent = `${entropy} bits of entropy`;
    };

    const renderGenerated = () => {
        outputText.textContent = generated;
        shareBtn.disabled = !generated || isSharing;
        setMeter(generated);
    };

    const generate = async () => {
        resetCopiedUi();
        if (mode === 'password') {
            generated = format === 'alphanumeric' ? generatePassword(length, options) : generateKey(format, length);
        } else {
            try {
                const words = await loadWordlist();
                passphraseWordlistSize = words.length;
                generated = generatePassphrase(words, wordCount, separator, capitalize, includeNumber);
            } catch {
                wordlistPromise = null;
                generated = '';
            }
        }
        renderGenerated();
    };

    let copyTimer: number | undefined;

    // Regenerating invalidates whatever is on the clipboard, so the tick clears with it.
    const resetCopiedUi = () => {
        outputEl.classList.remove('gen-output-copied');
        if (copyTimer) {
            clearTimeout(copyTimer);
            copyTimer = undefined;
        }
    };

    const handleCopy = async () => {
        if (!generated) return;
        const ok = await copyTextToClipboard(generated);
        if (!ok) return;
        outputEl.classList.add('gen-output-copied');
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = window.setTimeout(resetCopiedUi, 3000);
    };

    const setMode = (next: 'password' | 'passphrase') => {
        if (mode === next) return;
        mode = next;
        for (const tab of modeTabs) {
            tab.classList.toggle('gen-tab-active', tab.dataset.modeTab === mode);
        }
        passwordOptions.toggleAttribute('hidden', mode !== 'password');
        passphraseOptions.toggleAttribute('hidden', mode !== 'passphrase');
        void generate();
    };

    for (const tab of modeTabs) {
        tab.addEventListener('click', () => setMode(tab.dataset.modeTab as 'password' | 'passphrase'));
    }

    const applyLength = (raw: number) => {
        const snapped = decodableLength(format, raw);
        length = snapped < raw && raw > length ? raw + 1 : snapped;
        lengthInput.value = String(length);
        lengthDisplay.textContent = String(length);
    };

    lengthInput.addEventListener('input', () => {
        applyLength(Number(lengthInput.value));
        void generate();
    });

    formatSelect?.addEventListener('change', () => {
        format = formatSelect.value as KeyFormat;
        lengthInput.step = format === 'hex' ? '2' : '1';
        applyLength(length);
        charsetBoxes.toggleAttribute('hidden', format !== 'alphanumeric');
        lengthRow.toggleAttribute('hidden', format === 'uuid');
        void generate();
    });

    for (const input of charsetInputs) {
        input.addEventListener('change', () => {
            const key = input.dataset.charset as CharsetKey;
            const next = {...options, [key]: input.checked};
            const anyOn = Object.values(next).some(Boolean);
            if (!anyOn) {
                input.checked = true;
                return;
            }
            options[key] = input.checked;
            void generate();
        });
    }

    wordsSelect.addEventListener('change', () => {
        wordCount = Number(wordsSelect.value);
        void generate();
    });
    separatorSelect.addEventListener('change', () => {
        separator = separatorSelect.value;
        void generate();
    });
    capitalizeInput.addEventListener('change', () => {
        capitalize = capitalizeInput.checked;
        void generate();
    });
    includeNumberInput.addEventListener('change', () => {
        includeNumber = includeNumberInput.checked;
        void generate();
    });

    regenerateBtn.addEventListener('click', () => void generate());
    outputEl.addEventListener('click', () => void handleCopy());
    // role="button" does not bring keyboard activation with it.
    outputEl.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        void handleCopy();
    });

    shareBtn.addEventListener('click', async () => {
        if (!generated || isSharing) return;
        isSharing = true;
        shareLabel.textContent = 'Creating...';
        shareBtn.disabled = true;
        try {
            const {createSecretLink} = await loadSecretLinkCreator();
            const {link} = await createSecretLink(generated);
            if (link) {
                await showLinkReady(root, link, () => {
                    isSharing = false;
                    shareLabel.textContent = 'Share as link';
                    shareBtn.disabled = !generated;
                    void generate();
                });
                return;
            }
        } catch {}
        isSharing = false;
        shareLabel.textContent = 'Share as link';
        shareBtn.disabled = !generated;
    });

    void generate();
}
