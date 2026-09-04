import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';

import * as env from '@oxide/deploy-lib/env.js';
import { withResilientReads } from '@oxide/deploy-lib/resilient_node.js';
import { type SweepEvent, TestERC20Abi, getSipaSweeps, readResolver, resolveName } from '@oxide/l1-contracts';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { type Hex, type PublicClient, createPublicClient, http } from 'viem';

/**
 * Deposit to a registered name end-to-end (the stealth/SIPA path):
 *   1. CCIP-read-resolve the name on the current SIPAResolver → a stealth deposit address (SIPA).
 *   2. Mint ERC20 and transfer it to the SIPA.
 *   3. Wait for a relayer to sweep the SIPA; its `Sweep` event carries the L1→L2 inbox leaf index.
 *
 *   yarn workspace @oxide/scripts ops:mint-and-deposit <name> <amount>     e.g. alice.oxidedev.eth 1000
 */

const DEPOSIT_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 12_000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Mint/transfer the test token, padding viem's gas estimate by 50%. The first transfer to a SIPA grows a
 * new balance slot (a cold SSTORE); some RPCs' eth_estimateGas comes up a few gas short on that, so the
 * raw estimate runs out mid-store. The pad is refunded if unused.
 */
async function writeToken(
  l1: ReturnType<typeof createExtendedL1Client>,
  token: Hex,
  functionName: 'mint' | 'transfer',
  args: readonly [Hex, bigint],
): Promise<void> {
  const call = { address: token, abi: TestERC20Abi, functionName, args } as const;
  const gas = await l1.estimateContractGas({ ...call, account: l1.account });
  await l1.waitForTransactionReceipt({ hash: await l1.writeContract({ ...call, gas: (gas * 3n) / 2n }) });
}

async function main() {
  const name = process.argv[2];
  const amountStr = process.argv[3];
  if (!name || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:mint-and-deposit <name> <amount>');
  }
  const amount = BigInt(amountStr);

  const node = withResilientReads(createNodeClient({ url: env.nodeUrl(), apiKey: env.nodeApiKey() }));
  const info = await node.getNodeInfo();
  const chain = createEthereumChain([env.ethereumHost()], info.l1ChainId).chainInfo;
  const l1 = createExtendedL1Client([env.ethereumHost()], env.l1PrivateKey(), chain);
  const l1Public = createPublicClient({ chain, transport: http(env.ethereumHost()) }); // ccipRead on (default)
  const nameRegistry = env.nameRegistryAddress();
  const token = env.tokenAddress();

  // ── 1. Resolve the name to a stealth deposit address (SIPA) via CCIP-Read ───────────
  const sipaResolver = await readResolver(l1Public, nameRegistry);
  console.log(`Resolving ${name} via CCIP-Read on SIPAResolver ${sipaResolver}...`);
  const sipa = await resolveName(l1Public, sipaResolver, name);
  console.log(`  → deposit address (SIPA): ${sipa}`);

  // Snapshot the L1 tip so we only match the Sweep this deposit causes.
  const l1FromBlock = await l1Public.getBlockNumber();

  // ── 2. Mint ERC20 and send it to the SIPA (the deposit) ─────────────────────────────
  console.log(`Minting ${amount} TST to ${l1.account.address}...`);
  await writeToken(l1, token, 'mint', [l1.account.address, amount]);
  console.log(`Transferring ${amount} TST to the SIPA ${sipa}...`);
  await writeToken(l1, token, 'transfer', [sipa, amount]);
  console.log('  deposit sent.');

  // ── 3. Wait for a relayer to sweep the SIPA → its Sweep event ───────────────────────
  // The SIPA emits Sweep(index, amount) so the recipient can discover the deposit from L1 logs.
  // Reading it off the SIPA address we resolved pins it to exactly this deposit.
  console.log(`Waiting for the relayer to sweep the SIPA ${sipa}...`);
  const sweep = await waitForSweep(l1Public, sipa, l1FromBlock);
  console.log(
    `  deposit settled: inbox leaf index=${sweep.index} amount=${sweep.amount} (L1 block ${sweep.blockNumber}).`,
  );
  console.log('Done.');
}

/** Poll the SIPA's own `Sweep` event — emitted when the relayer sweeps it; `index` is the inbox leaf. */
async function waitForSweep(client: PublicClient, sipa: Hex, fromBlock: bigint): Promise<SweepEvent> {
  const deadline = Date.now() + DEPOSIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const sweeps = await getSipaSweeps(client, sipa, fromBlock);
      if (sweeps.length > 0) {
        return sweeps[sweeps.length - 1];
      }
    } catch (err) {
      const msg = (err as { shortMessage?: string; message: string }).shortMessage ?? (err as Error).message;
      console.warn(`  read failed (${msg.split('\n')[0]}), retrying...`);
    }
    await sleep(POLL_MS);
  }
  throw new Error('timed out waiting for the relayer to sweep the SIPA (Sweep event).');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
