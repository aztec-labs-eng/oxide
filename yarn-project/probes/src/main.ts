import { createLogger } from '@aztec-labs/foundation/log';

import { initTelemetry } from '@oxide/telemetry';

import { main } from './cli.js';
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

main(process.argv.slice(2), { probes, initTelemetry, env: process.env }).then(
  code => process.exit(code),
  err => {
    log.error(String(err));
    process.exit(1);
  },
);
