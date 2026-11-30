import type { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { Logger } from '@aztec-labs/foundation/log';
import type { BlockData } from '@aztec-labs/stdlib/block';

/** The freeze state of a source portal on L1. `OxidePortalContract` satisfies it. */
export interface PortalFreezeReader {
  readonly address: EthAddress;
  isFrozen(): Promise<boolean>;
  getFreezeCheckpointNumber(): Promise<CheckpointNumber>;
  getFreezeArchive(): Promise<Fr>;
}

/** A portal's freeze as read from L1. */
export interface PortalFreeze {
  address: EthAddress;
  checkpointNumber: CheckpointNumber;
  archive: Fr;
}

/**
 * Checks that the snapshot holds every portal's freeze, and returns the freezes. Refunds from a portal read the trees
 * at the block whose archive is the portal's freeze archive, so the snapshot must hold that block at or below its pin.
 * The match is on the block's archive, which the replay checks, not on the checkpoint record, which nothing checks.
 * Portals freeze at different checkpoints, so the pin must be at or after the latest freeze.
 */
export async function assertPortalFreezes(
  portals: PortalFreezeReader[],
  snapshot: {
    pinnedBlockNumber: BlockNumber;
    pinnedCheckpointNumber: CheckpointNumber;
    getBlockData(query: { archive: Fr }): Promise<BlockData | undefined>;
  },
  logger: Logger,
): Promise<PortalFreeze[]> {
  const freezes: PortalFreeze[] = [];
  for (const portal of portals) {
    if (!(await portal.isFrozen())) {
      throw new Error(`Portal ${portal.address} is not frozen, so the snapshot cannot be checked against its freeze.`);
    }
    const [checkpointNumber, archive] = await Promise.all([
      portal.getFreezeCheckpointNumber(),
      portal.getFreezeArchive(),
    ]);
    if (checkpointNumber > snapshot.pinnedCheckpointNumber) {
      throw new Error(
        `Portal ${portal.address} froze at checkpoint ${checkpointNumber}, after the snapshot's pinned checkpoint ` +
          `${snapshot.pinnedCheckpointNumber}. Recapture with a pin at or after the latest portal freeze.`,
      );
    }
    const block = await snapshot.getBlockData({ archive });
    if (
      !block?.archive.root.equals(archive) ||
      block.header.globalVariables.blockNumber > snapshot.pinnedBlockNumber ||
      block.checkpointNumber !== checkpointNumber
    ) {
      throw new Error(
        `Portal ${portal.address} froze at checkpoint ${checkpointNumber} with archive ${archive}, but the snapshot ` +
          `holds no block of that checkpoint with that archive.`,
      );
    }
    logger.info(`Portal ${portal.address} froze at checkpoint ${checkpointNumber} with archive ${archive}: matches`);
    freezes.push({ address: portal.address, checkpointNumber, archive });
  }
  return freezes;
}
