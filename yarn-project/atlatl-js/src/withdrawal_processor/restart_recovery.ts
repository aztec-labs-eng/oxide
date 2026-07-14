import type { AztecNode } from '@aztec/stdlib/interfaces/client';

import type { DiscoveryCursor } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

/**
 * Pick the canonical resume point from the store's cursor history, validating against the current chain.
 */
export async function resolveResumeCursor(
  store: WithdrawalJobStore,
  node: Pick<AztecNode, 'getBlock'>,
): Promise<DiscoveryCursor | undefined> {
  const cursors = await store.getCursors();
  if (cursors.length === 0) {
    return undefined;
  }

  // Walks the retained cursors newest-first and returns the first whose recorded block hash still matches the node's
  // block at that height.
  for (const cursor of cursors) {
    const block = await node.getBlock(cursor.blockNumber);
    if (block && (await block.hash()).toString() === cursor.blockHash) {
      if (cursor.checkpointNumber !== cursors[0].checkpointNumber) {
        // A match older than the newest cursor means the chain re-orged during downtime.
        // Drop orphaned jobs and cursors.
        await store.pruneJobs(cursor);
      }
      return cursor;
    }
  }

  // No retained cursor's block hash matches the chain. A re-org deeper than the retained history can't happen
  // (checkpoints are proven), so this almost always means the store belongs to a different chain or rollup.
  // Throw an error to alert the operator.
  throw new Error(
    `No stored withdrawal cursor matches the canonical chain across ${cursors.length} retained checkpoints ` +
      `(${cursors[cursors.length - 1].checkpointNumber}..${cursors[0].checkpointNumber}). The state database may ` +
      `belong to a different chain or node; refusing to prune.`,
  );
}
