import { createEthereumChain } from '@aztec/ethereum/chain';

import * as config from '@oxide/deploy-lib/config.js';
import { getSipaSweeps } from '@oxide/l1-contracts';

import 'dotenv/config';
import { type Address, createPublicClient, http } from 'viem';

/**
 * Block until a relayer sweeps a SIPA: poll its `Sweep` events from `<from-block>` (the `L1_BLOCK`
 * printed by `ops:resolve-name`) until one lands. Machine-readable output: `SWEEP_INDEX=<inbox leaf>`
 * and `SWEEP_AMOUNT=<amount>`.
 *
 * Usage: ops:wait-sweep <sipa> <from-block>
 */

const SWEEP_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 12_000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const sipa = process.argv[2] as Address | undefined;
  const fromBlockStr = process.argv[3];
  if (!sipa || !fromBlockStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:wait-sweep <sipa> <from-block>');
  }
  const fromBlock = BigInt(fromBlockStr);

  const chain = createEthereumChain([config.ethereumHost()], Number(config.requireEnvVar('L1_CHAIN_ID'))).chainInfo;
  const client = createPublicClient({ chain, transport: http(config.ethereumHost()) });

  console.log(`Waiting for a relayer to sweep the SIPA ${sipa} (from L1 block ${fromBlock})...`);
  const deadline = Date.now() + SWEEP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const sweeps = await getSipaSweeps(client, sipa, fromBlock);
      if (sweeps.length > 0) {
        const sweep = sweeps[sweeps.length - 1];
        console.log(`  swept in L1 block ${sweep.blockNumber}.`);
        console.log(`SWEEP_INDEX=${sweep.index}`);
        console.log(`SWEEP_AMOUNT=${sweep.amount}`);
        return;
      }
    } catch (err) {
      const msg = (err as { shortMessage?: string; message: string }).shortMessage ?? (err as Error).message;
      console.warn(`  read failed (${msg.split('\n')[0]}), retrying...`);
    }
    await sleep(POLL_MS);
  }
  throw new Error(`timed out waiting for the relayer to sweep ${sipa} (Sweep event).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
