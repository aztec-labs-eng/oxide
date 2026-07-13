import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber, type CheckpointNumber } from '@aztec/foundation/branded-types';
import type { L2Block } from '@aztec/stdlib/block';

/**
 * Minimum archive info every TEE-signed L1 finalization / refund proof needs: the archive
 * root (the public input the on-chain verifier checks against), the checkpoint it was committed
 * at, and the two surrounding L2 blocks (the operation anchor on one side, the membership-witness
 * reference on the other). Bundling them up here lets downstream helpers derive ancestry +
 * block-hash membership witnesses without re-querying the node.
 */
export interface ArchiveRef {
  root: Fr;
  checkpointNumber: CheckpointNumber;
  /** Last L2 block of the checkpoint; used as the operation anchor by the refund proof. */
  checkpointEndBlock: L2Block;
  /**
   * Number of the block whose `lastArchive.root` equals `root`, used as the witness reference to
   * get the block-hash membership witness. The block need not exist.
   */
  witnessReferenceBlockNumber: BlockNumber;
}

/**
 * Build an `ArchiveRef` from a known archive root. Looks up the checkpoint-end block (whose
 * archive IS `archiveRoot`) and derives the checkpoint number and witness-reference block number.
 *
 * Throws if the checkpoint-end block isn't on the node yet.
 */
export async function resolveArchive(node: AztecNode, archiveRoot: Fr): Promise<ArchiveRef> {
  if (archiveRoot.equals(Fr.ZERO)) {
    throw new Error('resolveArchive called with zero archive root.');
  }
  const checkpointEndBlock = await node.getBlockByArchive(archiveRoot);
  if (!checkpointEndBlock) {
    throw new Error(`No L2 block found whose archive matches ${archiveRoot}.`);
  }
  return {
    root: archiveRoot,
    checkpointNumber: checkpointEndBlock.checkpointNumber,
    checkpointEndBlock,
    witnessReferenceBlockNumber: BlockNumber(checkpointEndBlock.number + 1),
  };
}
