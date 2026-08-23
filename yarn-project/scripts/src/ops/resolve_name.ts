import { createEthereumChain } from '@aztec/ethereum/chain';

import * as config from '@oxide/deploy-lib/config.js';
import { resolveName } from '@oxide/l1-contracts';

import 'dotenv/config';
import { createPublicClient, http } from 'viem';

async function main() {
  const name = process.argv[2];
  if (!name) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:resolve-name <name>');
  }

  const chain = createEthereumChain([config.ethereumHost()], Number(config.requireEnvVar('L1_CHAIN_ID'))).chainInfo;
  const client = createPublicClient({ chain, transport: http(config.ethereumHost()) });

  const fromBlock = await client.getBlockNumber();
  console.log(`Resolving ${name} via CCIP-Read on AccountRegistry ${config.accountRegistryAddress()}...`);
  const sipa = await resolveName(client, config.accountRegistryAddress(), name);
  console.log(`SIPA=${sipa}`);
  console.log(`L1_BLOCK=${fromBlock}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
