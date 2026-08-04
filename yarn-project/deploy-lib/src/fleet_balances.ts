import { AztecAddress } from '@aztec/aztec.js/addresses';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';

import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { createPublicClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { readDevL2AccountAddress } from './aws_env.js';
import { ethereumHost, l1PrivateKey, nodeUrl, sponsoredFpcAddress } from './env.js';
import { profileFor } from './env_profile.js';
import type { DeployEnv } from './state.js';

/**
 * Registration gas gauges, published at the start of each registrar run. The registrar key is
 * shared env-wide, so its ETH gauge is per [Env]; the fee payer — the version operator on fee-juice
 * envs, the version's pinned sponsored FPC otherwise — is per [Env, Version].
 */
export async function publishFleetBalanceMetrics(env: DeployEnv, version: string, region: string): Promise<void> {
  const envDim = { Name: 'Env', Value: env };
  const data: { MetricName: string; Value: number; Dimensions: { Name: string; Value: string }[] }[] = [];

  const l1 = createPublicClient({ transport: http(ethereumHost()) });
  const wei = await l1.getBalance({ address: privateKeyToAccount(l1PrivateKey()).address });
  data.push({ MetricName: 'RegistrarEthBalance', Value: Number(wei) / 1e18, Dimensions: [envDim] });

  const feePayer =
    profileFor(env).feePayment === 'fee-juice'
      ? await readDevL2AccountAddress(env, version, 'operator').then(a => a && AztecAddress.fromStringUnsafe(a))
      : sponsoredFpcAddress();
  if (feePayer) {
    const balance = await getFeeJuiceBalance(feePayer, createAztecNodeClient(nodeUrl()));
    data.push({
      MetricName: 'FeeJuiceBalance',
      Value: Number(balance) / 1e18,
      Dimensions: [envDim, { Name: 'Version', Value: version }],
    });
  }

  await new CloudWatchClient({ region }).send(
    new PutMetricDataCommand({
      Namespace: 'Oxide/TeeFleet',
      MetricData: data.map(d => ({ ...d, Unit: 'None' as const })),
    }),
  );
}
