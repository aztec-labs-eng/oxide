import { createEthereumChain } from '@aztec/ethereum/chain';
import { RollupAbi } from '@aztec/l1-artifacts/RollupAbi';

import * as env from '@oxide/deploy-lib/env.js';
import { FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_GAS } from '@oxide/oxide-client/partial_epoch_proof_profit.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import 'dotenv/config';
import { type Address, createPublicClient, decodeFunctionData, http, parseAbiItem, toEventSelector } from 'viem';

/**
 * Measures what the rollup's epoch proof submissions cost per checkpoint covered, to re-derive
 * `ROLLUP__SUBMIT_EPOCH_PROOF_GAS_MODEL` after a rollup upgrade. Reads every `L2ProofVerified` of the last
 * `L1_LOG_LOOKBACK_BLOCKS` L1 blocks and takes each proof's checkpoint range from its transaction.
 *
 * Only first proofs are fitted: a proof that extends one already landed for its epoch skips the reward loop for
 * the checkpoints it repeats, so it costs less than a first proof of its length. A proof is first when the rollup's
 * proven tip in the block before it lies below its `start`, read from the rollup's state at that block, so a proof
 * the RPC leaves out of its logs costs a sample and nothing else. The RPC has to serve state that far back.
 *
 * The fit is gas through the FirstProverProofSubmitter, what the model prices: a proof the submitter captured
 * carries the portal's `FirstProverRecorded` log and already paid the capture; any other proof gets
 * `FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_GAS` added.
 *
 * Usage: ops:measure-epoch-proof-gas
 */

const LOG_CHUNK = 5_000n;
const PROOF_VERIFIED = parseAbiItem(
  'event L2ProofVerified(uint256 indexed checkpointNumber, address indexed proverId)',
);
const FIRST_PROVER_RECORDED = toEventSelector('FirstProverRecorded(uint256,address)');

interface Proof {
  block: bigint;
  start: bigint;
  checkpoints: bigint;
  first: boolean;
  captured: boolean;
  gasUsed: bigint;
  /** Through the submitter: `gasUsed`, plus the capture when the proof was not captured. */
  gas: bigint;
}

async function main() {
  const node = createNodeClient({ url: env.nodeUrl(), apiKey: env.nodeApiKey() });
  const { rollupAddress } = await node.getL1ContractAddresses();
  const rollup = rollupAddress.toString() as Address;
  const chain = createEthereumChain([env.ethereumHost()], Number(env.requireEnv('L1_CHAIN_ID'))).chainInfo;
  const client = createPublicClient({ chain, transport: http(env.ethereumHost()) });
  const head = await client.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const from = head > lookback ? head - lookback : 0n;
  const logs = [];
  for (let start = from; start <= head; start += LOG_CHUNK) {
    const end = start + LOG_CHUNK - 1n < head ? start + LOG_CHUNK - 1n : head;
    logs.push(...(await client.getLogs({ address: rollup, event: PROOF_VERIFIED, fromBlock: start, toBlock: end })));
  }
  console.log(`${logs.length} proof submissions in L1 blocks ${from} to ${head} on rollup ${rollup}`);

  const proofs: Proof[] = [];
  const seen = new Set<string>();
  for (const log of logs) {
    const hash = log.transactionHash;
    if (seen.has(hash)) {
      continue;
    }
    seen.add(hash);
    const [tx, receipt] = await Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]);
    let decoded;
    try {
      decoded = decodeFunctionData({ abi: RollupAbi, data: tx.input });
    } catch {
      console.log(`skipping ${hash}: not a submitEpochRootProof call (to ${tx.to})`);
      continue;
    }
    if (decoded.functionName !== 'submitEpochRootProof') {
      continue;
    }
    const [{ start, end }] = decoded.args;
    const captured = receipt.logs.some(l => l.topics[0] === FIRST_PROVER_RECORDED);
    const provenBefore = await client.readContract({
      address: rollup,
      abi: RollupAbi,
      functionName: 'getProvenCheckpointNumber',
      blockNumber: receipt.blockNumber - 1n,
    });
    proofs.push({
      block: receipt.blockNumber,
      start,
      checkpoints: end - start + 1n,
      first: provenBefore < start,
      captured,
      gasUsed: receipt.gasUsed,
      gas: captured ? receipt.gasUsed : receipt.gasUsed + FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_GAS,
    });
  }
  console.table(proofs);

  const fitted = proofs.filter(p => p.first);
  const n = fitted.length;
  const sx = fitted.reduce((sum, p) => sum + Number(p.checkpoints), 0);
  const sy = fitted.reduce((sum, p) => sum + Number(p.gas), 0);
  const sxx = fitted.reduce((sum, p) => sum + Number(p.checkpoints) ** 2, 0);
  const sxy = fitted.reduce((sum, p) => sum + Number(p.checkpoints) * Number(p.gas), 0);
  const denominator = n * sxx - sx * sx;
  if (denominator === 0) {
    throw new Error('need first proofs of at least two lengths to fit a model; widen L1_LOG_LOOKBACK_BLOCKS');
  }
  const perCheckpoint = (n * sxy - sx * sy) / denominator;
  const base = (sy - perCheckpoint * sx) / n;
  console.log(
    `${n} first proofs through the submitter: gas = ${Math.round(base)} + ${Math.round(perCheckpoint)} × checkpoints`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
