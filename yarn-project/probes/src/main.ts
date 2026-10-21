import { createLogger } from '@aztec-labs/foundation/log';

import { initTelemetry } from '@oxide/telemetry';

import { readConfig } from './refund_dry_run/config.js';
import { refundDryRunProbe } from './refund_dry_run/probe.js';
import { type Probe, type ProbeName, runProbe } from './runner.js';

const SERVICE_NAME = 'oxide-probes';
const log = createLogger('oxide:probes');

const PROBES = new Map<ProbeName, () => Probe>([
  [
    'refund_dry_run',
    () =>
      refundDryRunProbe(async () => {
        const { loadPortals } = await import('./refund_dry_run/live.js');
        return loadPortals(readConfig(process.env));
      }),
  ],
]);

async function main(): Promise<number> {
  const probe = PROBES.get(process.argv[2] as ProbeName);
  if (!probe) {
    throw new Error(`Usage: main.js <${[...PROBES.keys()].join('|')}>`);
  }
  const serviceVersion = process.env.OXIDE_PROBES_VERSION;
  const telemetry = await initTelemetry({ serviceName: SERVICE_NAME, serviceVersion });
  const outcome = await runProbe(probe(), {
    meter: telemetry.getMeter(SERVICE_NAME),
    timeoutMs: Number(process.env.OXIDE_PROBE_TIMEOUT_SECONDS || 1800) * 1000,
  });
  await telemetry.flush();
  await telemetry.stop();
  return outcome === 'failed' ? 1 : 0;
}

main().then(
  code => process.exit(code),
  err => {
    log.error(String(err));
    process.exit(1);
  },
);
