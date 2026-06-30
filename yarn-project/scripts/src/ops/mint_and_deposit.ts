import type { Fr } from '@aztec/aztec.js/fields';
import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';

import { OxideTestERC20Abi, RegistryAbi, SIPAAbi } from '@oxide/l1-contracts';

import {
  type Hex,
  type PublicClient,
  createPublicClient,
  decodeAbiParameters,
  encodeFunctionData,
  http,
  parseAbi,
  parseAbiParameters,
} from 'viem';
import { namehash } from 'viem/ens';

import * as env from '../lib/env.js';
import { withResilientReads } from '../lib/resilient_node.js';

/**
 * Deposit to a registered name end-to-end (the stealth/SIPA path):
 *   1. CCIP-read-resolve the name on the Registry → a stealth deposit address (SIPA).
 *   2. Mint ERC20 and transfer it to the SIPA.
 *   3. Wait for the resolver-service to notice the funded SIPA and publish the resolution to L2
 *      (observed via the SIPABroadcaster's tagged private log — the "deposit note").
 *   4. Wait for a relayer (run separately) to sweep the SIPA; its `Sweep` event carries the L1→L2 inbox leaf index.
 *
 *   yarn workspace @oxide/scripts ops:mint-and-deposit <name> <amount>     e.g. alice.oxidedev.eth 1000
 */

// The CCIP `addr(node)` getter the gateway answers — a standard ENS resolver interface (not an oxide
// contract), so it stays inline; the Registry (`resolve`) and SIPA (`Sweep`) ABIs come from @oxide/l1-contracts.
const ADDR_RESOLVER_ABI = parseAbi(['function addr(bytes32 node) view returns (address)']);

// The SIPABroadcaster emits a private log tagged with sha256("depositCreationArgs") when it publishes a
// resolution to L2 — the note we watch for. The tag is in field[1]; the payload (recipientHash, …) follows.
const CREATION_ARGS_PUBLISHING_TAG = sha256ToField([Buffer.from('depositCreationArgs')]);
const CREATION_ARGS_TAG_INDEX = 1;
const CREATION_ARGS_PAYLOAD_OFFSET = 2;

const PUBLISH_TIMEOUT_MS = 10 * 60_000;
const DEPOSIT_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 12_000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** DNS-wire-format encode a name (`alice.oxidedev.eth` → 05 'alice' 08 'oxidedev' 03 'eth' 00). */
function dnsEncode(name: string): Hex {
  const bytes: number[] = [];
  for (const label of name.split('.')) {
    const buf = Buffer.from(label, 'utf8');
    bytes.push(buf.length, ...buf);
  }
  bytes.push(0);
  return `0x${Buffer.from(bytes).toString('hex')}`;
}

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
  const call = { address: token, abi: OxideTestERC20Abi, functionName, args } as const;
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

  const node = withResilientReads(createAztecNodeClient(env.nodeUrl()));
  const info = await node.getNodeInfo();
  const chain = createEthereumChain([env.ethereumHost()], info.l1ChainId).chainInfo;
  const l1 = createExtendedL1Client([env.ethereumHost()], env.l1PrivateKey(), chain);
  const l1Public = createPublicClient({ chain, transport: http(env.ethereumHost()) }); // ccipRead on (default)
  const registry = env.registryAddress();
  const token = env.tokenAddress();

  // ── 1. Resolve the name to a stealth deposit address (SIPA) via CCIP-Read ───────────
  console.log(`Resolving ${name} via CCIP-Read on Registry ${registry}...`);
  const resolveData = encodeFunctionData({ abi: ADDR_RESOLVER_ABI, functionName: 'addr', args: [namehash(name)] });
  const resolved = (await l1Public.readContract({
    address: registry,
    abi: RegistryAbi,
    functionName: 'resolve',
    args: [dnsEncode(name), resolveData],
  })) as Hex;
  const [sipa] = decodeAbiParameters(parseAbiParameters('address'), resolved);
  console.log(`  → deposit address (SIPA): ${sipa}`);

  // Snapshot L1 + L2 positions so we only watch for the events this deposit causes.
  const l1FromBlock = await l1Public.getBlockNumber();
  const l2FromBlock = await node.getBlockNumber();

  // ── 2. Mint ERC20 and send it to the SIPA (the deposit) ─────────────────────────────
  console.log(`Minting ${amount} TST to ${l1.account.address}...`);
  await writeToken(l1, token, 'mint', [l1.account.address, amount]);
  console.log(`Transferring ${amount} TST to the SIPA ${sipa}...`);
  await writeToken(l1, token, 'transfer', [sipa, amount]);
  console.log('  deposit sent.');

  // ── 3. Wait for the resolver to publish the resolution on L2 (the deposit note) ─────
  console.log('Waiting for the resolver to publish the resolution on L2 (watching for the deposit note)...');
  const publish = await waitForPublish(node, l2FromBlock);
  console.log(
    `  resolver published at L2 block ${publish.blockNumber} ` +
      `(recipientHash=${publish.fields[CREATION_ARGS_PAYLOAD_OFFSET].toString()}).`,
  );

  // ── 4. Wait for a relayer to sweep the SIPA → its Sweep event ───────────────────────
  // The SIPA emits Sweep(index, amount) so the recipient can discover the deposit from L1 logs.
  // Reading it off the SIPA address we resolved pins it to exactly this deposit.
  console.log(`Waiting for the relayer to sweep the SIPA ${sipa}...`);
  const sweep = await waitForSweep(l1Public, sipa, l1FromBlock);
  console.log(
    `  deposit settled: inbox leaf index=${sweep.index} amount=${sweep.amount} (L1 block ${sweep.blockNumber}).`,
  );
  console.log('Done.');
}

/** Poll L2 blocks from `fromBlock` for the SIPABroadcaster's tagged resolution log. */
async function waitForPublish(
  node: ReturnType<typeof withResilientReads>,
  fromBlock: number,
): Promise<{ blockNumber: number; fields: Fr[] }> {
  const deadline = Date.now() + PUBLISH_TIMEOUT_MS;
  let next = fromBlock + 1;
  while (Date.now() < deadline) {
    const tip = await node.getBlockNumber();
    for (; next <= tip; next++) {
      const block = await node.getBlock(BlockNumber(next));
      for (const effect of block?.body.txEffects ?? []) {
        const log = effect.privateLogs.find(l =>
          l.fields[CREATION_ARGS_TAG_INDEX].equals(CREATION_ARGS_PUBLISHING_TAG),
        );
        if (log) {
          return { blockNumber: next, fields: log.fields };
        }
      }
    }
    await sleep(POLL_MS);
  }
  throw new Error('timed out waiting for the resolver to publish the resolution on L2.');
}

/** Poll the SIPA's own `Sweep` event — emitted when the relayer sweeps it; `index` is the inbox leaf. */
async function waitForSweep(
  client: PublicClient,
  sipa: Hex,
  fromBlock: bigint,
): Promise<{ index: bigint; amount: bigint; blockNumber: bigint }> {
  const deadline = Date.now() + DEPOSIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const logs = await client.getContractEvents({
      address: sipa,
      abi: SIPAAbi,
      eventName: 'Sweep',
      fromBlock,
      toBlock: 'latest',
    });
    if (logs.length > 0) {
      const e = logs[logs.length - 1];
      return { index: e.args.index!, amount: e.args.amount!, blockNumber: e.blockNumber! };
    }
    await sleep(POLL_MS);
  }
  throw new Error('timed out waiting for the relayer to sweep the SIPA (Sweep event).');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
