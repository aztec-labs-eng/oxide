import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { ViemClient } from '@aztec/ethereum/types';
import { maxBigint } from '@aztec/foundation/bigint';
import { Logger, createLogger } from '@aztec/foundation/log';

import { oldestRelevantCaptureTimestamp } from './capture_scan_floor.js';

export interface ResolveStartBlockOptions {
  client: ViemClient;
  rollup: RollupContract;
  /** Size of the rollup's circular checkpoint-log buffer. */
  roundaboutSize: number;
  /** Blocks stepped per probe. The block returned can be up to one step below the window it looks for. */
  maxBlockRange: bigint;
  log?: Logger;
}

/**
 * The L1 block the FirstProverTracker should scan from.
 *
 * The collector keeps no progress across restarts: a claim outlives at most one checkpoint-log window, so every
 * start replays whatever is still claimable and rediscovers it. Replay costs nothing but RPC reads, since the
 * batch submitter drops claims already recorded on chain before it builds a batch.
 *
 * The walk steps back from the head until a block predates the floor: the epoch start of the oldest checkpoint
 * the rollup can still read. Starting a step early only lengthens the first scan; starting late would forfeit a
 * claimable capture.
 */
export async function resolveStartBlock(opts: ResolveStartBlockOptions): Promise<bigint> {
  const { client, maxBlockRange } = opts;
  const log = opts.log ?? createLogger('atlatl:start-block-resolver');

  const head = await client.getBlockNumber();
  const floorTs = await oldestRelevantCaptureTimestamp(opts.rollup, opts.roundaboutSize, head);

  let block = head;
  while (block > 0n) {
    block = maxBigint(block - maxBlockRange, 0n);
    const { timestamp } = await client.getBlock({ blockNumber: block });
    if (timestamp <= floorTs) {
      break;
    }
  }

  log.debug(`Scanning first-prover captures from L1 block ${block} (head ${head})`);
  return block;
}
