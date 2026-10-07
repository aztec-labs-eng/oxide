import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';

import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { Metrics, initTelemetry } from '@oxide/telemetry';

import { createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { readDevL2AccountAddress } from './deployment_env.js';
import { ethereumHost, l1PrivateKey, nodeApiKey, nodeUrl } from './env.js';
import type { DeploymentEnv } from './state.js';

/**
 * Registration gas gauges, published at the start of each registrar run. The registrar key is
 * shared env-wide, so its ETH gauge is alarmed per [Env]; the fee payer — the version's operator
 * account — is per [Env, Version].
 *
 * Record then flush, never stop(): the telemetry client must survive warm Lambda re-invocations.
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
    const balance = await getFeeJuiceBalance(feePayer, createNodeClient({ url: nodeUrl(), apiKey: nodeApiKey() }));
    meter.createGauge(Metrics.TEE_REGISTRAR_FEE_JUICE_BALANCE).record(Number(balance) / 1e18);
  }

  await telemetry.flush();
}
