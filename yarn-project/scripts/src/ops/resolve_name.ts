import { createEthereumChain } from '@aztec/ethereum/chain';

import * as env from '@oxide/deploy-lib/env.js';
import { readDefaultSipaResolver, resolveName } from '@oxide/l1-contracts';

import 'dotenv/config';
import { createPublicClient, http } from 'viem';

/**
 * CCIP-resolve a registered name to a fresh stealth deposit address (SIPA). Every resolution mints a new
 * SIPA bound to the version the deployment env's resolver currently serves, so the printed address works as the L1
 * recipient of any deposit or refund. Machine-readable output: `SIPA=0x…` plus `L1_BLOCK=<tip>` (where a
 * sweep watch should start).
 *
 * Usage: ops:resolve-name <name>     e.g. alice.oxidedev.eth
 */
async function main() {
  const name = process.argv[2];
  if (!name) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:resolve-name <name>');
  }

  const chain = createEthereumChain([env.ethereumHost()], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const client = createPublicClient({ chain, transport: http(env.ethereumHost()) }); // ccipRead on (default)

  const fromBlock = await client.getBlockNumber();
  const sipaResolver = await readDefaultSipaResolver(client, env.accountRegistryAddress());
  console.log(`Resolving ${name} via CCIP-Read on SIPAResolver ${sipaResolver}...`);
  const sipa = await resolveName(client, sipaResolver, name);
  console.log(`SIPA=${sipa}`);
  console.log(`L1_BLOCK=${fromBlock}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
