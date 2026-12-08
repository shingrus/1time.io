import {createShortToken, encryptShortSecretMessage, shortSaveSchemeVersion} from './protocol.mjs';
import {Constants, createBurnToken, postJson} from './util.js';

async function postSaveSecret(payload) {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return await postJson('saveSecret', payload);
        } catch (error) {
            if (error.status !== 503 || error.body?.status !== 'retry' || attempt > 2) throw error;
            await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        }
    }
}

export async function createSecretLink(secretMessage, options = {}) {
    // views: 1 (default, burn after reading) or N > 1 (up to the backend's maxViews).
    const {secretKey = '', durationSeconds = Constants.defaultDurationSeconds, views = 1} = options;

    if (!secretMessage) {
        throw new Error('Secret message is required');
    }

    const token = createShortToken(durationSeconds);
    const {encryptedMessage, readTokenHash, id} = await encryptShortSecretMessage(secretMessage, token, secretKey);
    const {burnToken, burnTokenHash} = await createBurnToken();

    const data = await postSaveSecret({
        secretMessage: encryptedMessage,
        readTokenHash,
        burnTokenHash,
        id,
        v: shortSaveSchemeVersion,
        duration: durationSeconds,
        ...(views !== 1 && {views}),
    });

    if (data.status !== 'ok' || data.newId !== id) {
        throw Object.assign(new Error('Failed to create secret link'), {saveStatus: data.status});
    }

    void import('./mySecrets.js')
        .then(({recordSecret}) => recordSecret({id, kind: 'message', durationSeconds, views, burnToken}))
        .catch(() => {});

    return {
        newId: id,
        link: `${window.location.origin}/v/#${token}`,
    };
}
