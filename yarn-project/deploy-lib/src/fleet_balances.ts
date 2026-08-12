import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';

import { Metrics, initTelemetry } from '@oxide/telemetry';

import { createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { readDevL2AccountAddress } from './deployment_env.js';
import { ethereumHost, l1PrivateKey, nodeUrl } from './env.js';
import type { DeploymentEnv } from './state.js';

/**
 * Registration gas gauges, published at the start of each registrar run through the env's private
 * OTel collector (standard OTEL_EXPORTER_OTLP_METRICS_ENDPOINT wiring; without it this is a no-op).
 * The registrar key is shared env-wide, so its ETH gauge is per [Env] (a dedicated awsemf
 * dimension set drops service.version); the fee payer — the version's operator account — is per
 * [Env, Version].
 *
 * The registrar is a short-lived Lambda: record then flush, and never stop() — the module-level
 * telemetry client must survive for warm re-invocations of the same container.
 */
export async function publishFleetBalanceMetrics(deploymentEnv: DeploymentEnv, version: string): Promise<void> {
  const telemetry = await initTelemetry({ serviceName: 'oxide-tee-registrar', serviceVersion: version });
  const meter = telemetry.getMeter('oxide-tee-registrar');

  const l1 = createPublicClient({ transport: http(ethereumHost()) });
  const wei = await l1.getBalance({ address: privateKeyToAccount(l1PrivateKey()).address });
  meter.createGauge(Metrics.TEE_REGISTRAR_ETH_BALANCE).record(Number(wei) / 1e18);

  const operator = await readDevL2AccountAddress(deploymentEnv, version, 'operator');
  const feePayer = operator && AztecAddress.fromStringUnsafe(operator);
  if (feePayer) {
    const balance = await getFeeJuiceBalance(feePayer, createAztecNodeClient(nodeUrl()));
    meter.createGauge(Metrics.TEE_REGISTRAR_FEE_JUICE_BALANCE).record(Number(balance) / 1e18);
  }

  await telemetry.flush();
}
