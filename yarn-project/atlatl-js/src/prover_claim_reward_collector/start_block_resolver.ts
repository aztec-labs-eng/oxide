import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { ProverClaimStore } from './store.js';

export interface ResolveStartBlockOptions {
  pool: PoolContract;
  store: ProverClaimStore;
  proverId: EthAddress;
  /** Capture to start from, overriding a persisted checkpoint. Must be one of the prover's own captures. */
  startCheckpoint?: CheckpointNumber;
  log?: Logger;
}

/**
 * The L1 block the FirstProverTracker should scan from.
 * Picked from `startCheckpoint` > persisted state > earliest capture > current head.
 */
export async function resolveStartBlock(opts: ResolveStartBlockOptions): Promise<bigint> {
  const { pool, store, proverId, startCheckpoint } = opts;
  const log = opts.log ?? createLogger('atlatl:start-block-resolver');

  if (startCheckpoint !== undefined) {
    const [capture] = await pool.getFirstProverRecordedEvents({ prover: proverId, checkpointNumber: startCheckpoint });
    if (!capture) {
      throw new Error(
        `No FirstProverRecorded capture for prover ${proverId} at checkpoint ${startCheckpoint}; ` +
          `startCheckpoint must be one of the prover's own captures`,
      );
    }
    return capture.l1BlockNumber;
  }

  if ((await store.getLastProcessedCheckpoint()) !== undefined) {
    // When a persisted checkpoint exists and is used in the tracker's resume path, any fromBlock at or below the
    // resume point is ignored. Returning 0 so it won't surpass the resume point.
    return 0n;
  }

  const captures = await pool.getFirstProverRecordedEvents({ prover: proverId });
  // No captures means no historical rewards; skip all history and start at the head.
  if (captures.length === 0) {
    log.debug(`No captures for prover ${proverId}; starting from the current head`);
    return await pool.client.getBlockNumber();
  }

  return captures[0].l1BlockNumber;
}
