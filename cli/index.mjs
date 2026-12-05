#!/usr/bin/env node

import {run} from './lib.mjs';

const controller = new AbortController();
if (process.argv[2] === 'request' && process.argv.includes('--wait')) {
    for (const signalName of ['SIGINT', 'SIGTERM']) {
        process.on(signalName, () => {
            if (controller.signal.aborted) {
                process.exit(130);
            }
            controller.abort();
        });
    }
}

const flushed = (stream) => new Promise((resolve) => {
    stream.on('error', resolve);
    stream.write('', resolve);
});

const exitCode = await run(undefined, {signal: controller.signal});
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(exitCode);
