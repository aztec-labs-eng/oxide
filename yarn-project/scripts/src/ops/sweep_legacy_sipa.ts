import { createEthereumChain } from '@aztec-labs/ethereum/chain';

import * as env from '@oxide/deploy-lib/env.js';
import { encodeSweepForSubsidy } from '@oxide/l1-contracts';

import 'dotenv/config';
import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/**
 * Sweeps one legacy portal-bound SIPA through the old DepositSubsidy. New table-based SIPAs do not use this script.
 *
 * Usage: ops:sweep-legacy-sipa <sipa> <token> <intent-data-hex>
 * Env: LEGACY_DEPOSIT_SUBSIDY, ETHEREUM_HOST, L1_CHAIN_ID, L1_PRIVATE_KEY
 */
async function main() {
  const sipa = process.argv[2] as Address | undefined;
  const token = process.argv[3] as Address | undefined;
  const intentData = process.argv[4] as Hex | undefined;
  if (!sipa || !token || !intentData) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:sweep-legacy-sipa <sipa> <token> <intent-data-hex>');
  }
  const subsidy = env.requireEnv('LEGACY_DEPOSIT_SUBSIDY') as Address;
  const chain = createEthereumChain([env.ethereumHost()], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const account = privateKeyToAccount(env.l1PrivateKey());
  const publicClient = createPublicClient({ chain, transport: http(env.ethereumHost()) });
  const wallet = createWalletClient({ account, chain, transport: http(env.ethereumHost()) });
  const data = encodeSweepForSubsidy(sipa, {
    token,
    relayer: account.address,
    intentData,
    proofs: '0x',
  });
  const hash = await wallet.sendTransaction({ to: subsidy, data });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`Legacy sweep reverted in ${hash}`);
  }
  console.log(`swept legacy SIPA ${sipa} in ${hash}`);
}

void main();
