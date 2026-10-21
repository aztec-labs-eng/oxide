import { createLogger } from '@aztec-labs/foundation/log';

import { initTelemetry } from '@oxide/telemetry';

import { runAndExit } from './cli.js';
import { readConfig } from './refund_dry_run/config.js';
import { refundDryRunProbe } from './refund_dry_run/probe.js';

const log = createLogger('oxide:probes');

const probes = new Map([
  [
    'refund_dry_run' as const,
    () =>
      refundDryRunProbe(async () => {
        const { loadPortals } = await import('./refund_dry_run/live.js');
        return loadPortals(readConfig(process.env));
      }),
  ],
]);

void runAndExit(
  process.argv.slice(2),
  { probes, initTelemetry, env: process.env },
  code => process.exit(code),
  message => log.error(message),
);
