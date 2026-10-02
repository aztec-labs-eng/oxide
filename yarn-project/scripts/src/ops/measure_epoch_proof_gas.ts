import { createEthereumChain } from '@aztec/ethereum/chain';
import { RollupAbi } from '@aztec/l1-artifacts/RollupAbi';

import * as env from '@oxide/deploy-lib/env.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import 'dotenv/config';
import { type Address, type Hex, createPublicClient, decodeFunctionData, http, parseAbiItem } from 'viem';

/**
 * Measures what the rollup's epoch proof submissions cost per checkpoint covered, to re-derive
 * `ROLLUP__SUBMIT_EPOCH_PROOF_GAS_MODEL` after a rollup upgrade. Reads every `L2ProofVerified` of the last
 * `L1_LOG_LOOKBACK_BLOCKS` L1 blocks, takes each proof's checkpoint range from its transaction, and fits
 * `gas = base + perCheckpoint × checkpoints` over first proofs only: a proof that extends one already landed for its
 * epoch skips the reward loop for the checkpoints it repeats, so it costs less than a first proof of its length.
 * The fit excludes the FirstProverProofSubmitter's capture, which these proofs do not pay.
 *
 * Usage: ops:measure-epoch-proof-gas
 */

const LOG_CHUNK = 5_000n;
const PROOF_VERIFIED = parseAbiItem(
  'event L2ProofVerified(uint256 indexed checkpointNumber, address indexed proverId)',
);

interface Proof {
  block: bigint;
  start: bigint;
  checkpoints: bigint;
  gasUsed: bigint;
}

async function main() {
  const node = createNodeClient({ url: env.nodeUrl(), apiKey: env.nodeApiKey() });
  const { rollupAddress } = await node.getL1ContractAddresses();
  const chain = createEthereumChain([env.ethereumHost()], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const client = createPublicClient({ chain, transport: http(env.ethereumHost()) });

  const head = await client.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const from = head > lookback ? head - lookback : 0n;
  const hashes = new Set<Hex>();
  for (let start = from; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n < head ? start + LOG_CHUNK - 1n : head;
    const logs = await client.getLogs({
      address: rollupAddress.toString() as Address,
      event: PROOF_VERIFIED,
      fromBlock: start,
      toBlock: end,
    });
    logs.forEach(log => hashes.add(log.transactionHash));
  }
  console.log(`${hashes.size} proof submissions in L1 blocks ${from} to ${head} on rollup ${rollupAddress}`);

  const proofs: Proof[] = [];
  for (const hash of hashes) {
    const [tx, receipt] = await Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]);
    const { functionName, args } = decodeFunctionData({ abi: RollupAbi, data: tx.input });
    if (functionName !== 'submitEpochRootProof' || receipt.status !== 'success') {
      continue;
    }
    const [{ start, end }] = args;
    proofs.push({ block: receipt.blockNumber, start, checkpoints: end - start + 1n, gasUsed: receipt.gasUsed });
  }
  proofs.sort((a, b) => Number(a.block - b.block));

  const starts = new Set<bigint>();
  const first: Proof[] = [];
  for (const proof of proofs) {
    if (!starts.has(proof.start)) {
      starts.add(proof.start);
      first.push(proof);
    }
  }
  console.table(first);
  if (first.length < 2) {
    throw new Error('need first proofs of at least two lengths to fit a model; widen L1_LOG_LOOKBACK_BLOCKS');
  }

  const n = first.length;
  const sx = first.reduce((sum, p) => sum + Number(p.checkpoints), 0);
  const sy = first.reduce((sum, p) => sum + Number(p.gasUsed), 0);
  const sxx = first.reduce((sum, p) => sum + Number(p.checkpoints) ** 2, 0);
  const sxy = first.reduce((sum, p) => sum + Number(p.checkpoints) * Number(p.gasUsed), 0);
  const perCheckpoint = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const base = (sy - perCheckpoint * sx) / n;
  console.log(`${n} first proofs: gas = ${Math.round(base)} + ${Math.round(perCheckpoint)} × checkpoints`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
