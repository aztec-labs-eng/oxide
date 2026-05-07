import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { BlockNumber, type CheckpointNumber } from '@aztec/foundation/branded-types';
import { retryUntil } from '@aztec/foundation/retry';
import type { L2Block } from '@aztec/stdlib/block';

// TODO(alvaro): Review this, seems like claude really made a mess of this. Completely unparsable, probably delete.
export interface ResolvedArchive {
  checkpointNumber: CheckpointNumber;
  root: Fr;
  /** Last L2 block of the checkpoint. */
  checkpointEndBlock: L2Block;
  /**
   * Block immediately after `checkpointEndBlock`, used as the witness reference. Its
   * `lastArchive.root` equals `root`, which is what membership witnesses prove against.
   */
  witnessReferenceBlock: L2Block;
}

/**
 * Polls the rollup contract until the archive root for `checkpointNumber` is published on
 * L1 AND the L2 node has indexed both the checkpoint-end block and the next block (which
 * carries the archive in `lastArchive.root`). Returns once all three are available.
 *
 * Defaults match testnet usage (poll forever, 15s interval). e2e tests typically pass a
 * tighter `timeoutSeconds` for fast feedback.
 */
export async function resolveArchiveForCheckpoint(
  node: AztecNode,
  rollup: RollupContract,
  checkpointNumber: CheckpointNumber,
  { timeoutSeconds = 0, intervalSeconds = 15 }: { timeoutSeconds?: number; intervalSeconds?: number } = {},
): Promise<ResolvedArchive> {
  return retryUntil(
    async () => {
      const root = await rollup.archiveAt(checkpointNumber);
      if (root.equals(Fr.ZERO)) {
        return undefined;
      }
      const checkpointEndBlock = await node.getBlockByArchive(root);
      if (!checkpointEndBlock) {
        return undefined;
      }
      const witnessReferenceBlock = await node.getBlock(BlockNumber(checkpointEndBlock.number + 1));
      if (!witnessReferenceBlock?.header.lastArchive.root.equals(root)) {
        return undefined;
      }
      return { checkpointNumber, root, checkpointEndBlock, witnessReferenceBlock };
    },
    'archive checkpoint',
    timeoutSeconds,
    intervalSeconds,
  );
}
