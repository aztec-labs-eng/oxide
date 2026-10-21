import { createLogger } from '@aztec-labs/foundation/log';

import { initTelemetry } from '@oxide/telemetry';

import { readAppConfig } from './app_config.js';
import { main } from './cli.js';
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
  [
    'self_sipa_deposit' as const,
    () =>
      selfSipaDepositProbe(async () => {
        const { loadSelfSipa, readSelfSipaConfig } = await import('./self_sipa_deposit/live.js');
        return loadSelfSipa(readSelfSipaConfig(process.env));
      }),
  ],
  [
    'sponsored_tx' as const,
    () =>
      sponsoredTxProbe(async () => {
        const { loadSponsoredTx } = await import('./sponsored_tx/live.js');
        return loadSponsoredTx(readAppConfig(process.env));
      }),
  ],
]);

void runAndExit(
  process.argv.slice(2),
  { probes, initTelemetry, env: process.env },
  code => process.exit(code),
  message => log.error(message),
);
