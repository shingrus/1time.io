import {copyFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const cliDir = resolve(scriptDir, '..');
const syncedFiles = ['protocol.mjs', 'requestProtocol.mjs'];

for (const file of syncedFiles) {
    await copyFile(resolve(cliDir, '../frontend/src/lib', file), resolve(cliDir, file));
}
