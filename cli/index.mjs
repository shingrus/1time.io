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

const exitCode = await run(undefined, {signal: controller.signal});
process.exit(exitCode);
