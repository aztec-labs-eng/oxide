import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';

import { Metrics, initTelemetry } from '@oxide/telemetry';

import { createPublicClient, http } from 'viem';

import { readDevL2AccountAddress } from './env.js';
import { ethereumHost, l1Account, nodeUrl } from './config.js';
import type { Env } from './state.js';

/**
 * Registration gas gauges, published at the start of each registrar run. The registrar key is
 * shared env-wide, so its ETH gauge is alarmed per [Env]; the fee payer — the version's operator
 * account — is per [Env, Version].
 *
 * Record then flush, never stop(): the telemetry client must survive warm Lambda re-invocations.
 */
export async function publishFleetBalanceMetrics(env: Env, version: string): Promise<void> {
  const telemetry = await initTelemetry({ serviceName: 'oxide-tee-registrar', serviceVersion: version });
  const meter = telemetry.getMeter('oxide-tee-registrar');

  const l1 = createPublicClient({ transport: http(ethereumHost()) });
  const wei = await l1.getBalance({ address: (await l1Account()).address });
  meter.createGauge(Metrics.TEE_REGISTRAR_ETH_BALANCE).record(Number(wei) / 1e18);

  const operator = await readDevL2AccountAddress(env, version, 'operator');
  const feePayer = operator && AztecAddress.fromStringUnsafe(operator);
  if (feePayer) {
    const balance = await getFeeJuiceBalance(feePayer, createAztecNodeClient(nodeUrl()));
    meter.createGauge(Metrics.TEE_REGISTRAR_FEE_JUICE_BALANCE).record(Number(balance) / 1e18);
  }

  await telemetry.flush();
}
