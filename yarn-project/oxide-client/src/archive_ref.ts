import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber, type CheckpointNumber } from '@aztec/foundation/branded-types';
import type { L2Block } from '@aztec/stdlib/block';

/**
 * Minimum archive info every TEE-signed L1 finalization / forced-exit proof needs: the archive
 * root (the public input the on-chain verifier checks against), the checkpoint it was committed
 * at, and the two surrounding L2 blocks (the operation anchor on one side, the membership-witness
 * reference on the other). Bundling them up here lets downstream helpers derive ancestry +
 * block-hash membership witnesses without re-querying the node.
 */
export interface ArchiveRef {
  root: Fr;
  checkpointNumber: CheckpointNumber;
  /** Last L2 block of the checkpoint; used as the operation anchor by the forced-exit proof. */
  checkpointEndBlock: L2Block;
  /** Block whose `lastArchive.root` equals `root`; used as the membership witness reference. */
  witnessReferenceBlock: L2Block;
}

/**
 * Build an `ArchiveRef` from a known archive root. Looks up the checkpoint-end block (whose
 * archive IS `archiveRoot`) and the immediately following block (whose `lastArchive` IS
 * `archiveRoot`); derives the checkpoint number from the checkpoint-end block.
 *
 * One-shot: throws if either block isn't on the node yet. Also throws if the two blocks exist
 * but don't form a valid pair (would indicate a reorg).
 */
export async function resolveArchive(node: AztecNode, archiveRoot: Fr): Promise<ArchiveRef> {
  if (archiveRoot.equals(Fr.ZERO)) {
    throw new Error('resolveArchive called with zero archive root.');
  }
  const checkpointEndBlock = await node.getBlockByArchive(archiveRoot);
  if (!checkpointEndBlock) {
    throw new Error(`No L2 block found whose archive matches ${archiveRoot}.`);
  }
  const witnessReferenceBlock = await node.getBlock(BlockNumber(checkpointEndBlock.number + 1));
  if (!witnessReferenceBlock) {
    throw new Error(
      `No L2 block ${checkpointEndBlock.number + 1} available yet; the witness-reference block needed for archive ${archiveRoot} has not been produced.`,
    );
  }
  if (!witnessReferenceBlock.header.lastArchive.root.equals(archiveRoot)) {
    throw new Error(
      `Witness-reference block ${witnessReferenceBlock.hash} lastArchive ${witnessReferenceBlock.header.lastArchive.root} does not match archive ${archiveRoot}.`,
    );
  }
  return {
    root: archiveRoot,
    checkpointNumber: checkpointEndBlock.checkpointNumber,
    checkpointEndBlock,
    witnessReferenceBlock,
  };
}
