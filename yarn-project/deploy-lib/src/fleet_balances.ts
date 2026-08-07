import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';

import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { readDevL2AccountAddress } from './deployment_env.js';
import { ethereumHost, l1PrivateKey, nodeUrl } from './env.js';
import type { DeploymentEnv } from './state.js';

/**
 * Registration gas gauges, published at the start of each registrar run. The registrar key is
 * shared env-wide, so its ETH gauge is per [Env]; the fee payer — the version's operator account —
 * is per [Env, Version].
 */
export async function publishFleetBalanceMetrics(
  deploymentEnv: DeploymentEnv,
  version: string,
  region: string,
): Promise<void> {
  const deploymentEnvDim = { Name: 'DeploymentEnv', Value: deploymentEnv };
  const data: { MetricName: string; Value: number; Dimensions: { Name: string; Value: string }[] }[] = [];

  const l1 = createPublicClient({ transport: http(ethereumHost()) });
  const wei = await l1.getBalance({ address: privateKeyToAccount(l1PrivateKey()).address });
  data.push({ MetricName: 'RegistrarEthBalance', Value: Number(wei) / 1e18, Dimensions: [deploymentEnvDim] });

  const operator = await readDevL2AccountAddress(deploymentEnv, version, 'operator');
  const feePayer = operator && AztecAddress.fromStringUnsafe(operator);
  if (feePayer) {
    const balance = await getFeeJuiceBalance(feePayer, createAztecNodeClient(nodeUrl()));
    data.push({
      MetricName: 'FeeJuiceBalance',
      Value: Number(balance) / 1e18,
      Dimensions: [deploymentEnvDim, { Name: 'Version', Value: version }],
    });
  }

  await new CloudWatchClient({ region }).send(
    new PutMetricDataCommand({
      Namespace: 'Oxide/TeeFleet',
      MetricData: data.map(d => ({ ...d, Unit: 'None' as const })),
    }),
  );
}
