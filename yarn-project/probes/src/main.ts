import { createLogger } from '@aztec-labs/foundation/log';

import { initTelemetry } from '@oxide/telemetry';

import { claimFpcNotConfigured } from './claim_fpc.js';
import { runAndExit } from './cli.js';
import { readConfig } from './refund_dry_run/config.js';
import { refundDryRunProbe } from './refund_dry_run/probe.js';
import { selfSipaDepositProbe } from './self_sipa_deposit/probe.js';
import { sponsoredTxProbe } from './sponsored_tx/probe.js';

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
  ['self_sipa_deposit' as const, () => selfSipaDepositProbe(claimFpcNotConfigured)],
  ['sponsored_tx' as const, () => sponsoredTxProbe(claimFpcNotConfigured)],
]);

void runAndExit(
  process.argv.slice(2),
  { probes, initTelemetry, env: process.env },
  code => process.exit(code),
  message => log.error(message),
);
