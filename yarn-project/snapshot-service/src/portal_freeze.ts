import type { CheckpointNumber } from '@aztec/foundation/branded-types';
import type { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';
import type { CheckpointData } from '@aztec/stdlib/checkpoint';

/** The freeze state of a source portal on L1. `OxidePortalContract` satisfies it. */
export interface PortalFreezeReader {
  readonly address: EthAddress;
  isFrozen(): Promise<boolean>;
  getFreezeCheckpointNumber(): Promise<CheckpointNumber>;
  getFreezeArchive(): Promise<Fr>;
}

/**
 * Checks that the snapshot holds every portal's freeze. Refunds from a portal prove against the archive root the
 * portal froze at, so the snapshot must reach that checkpoint and agree with L1 on its root. Portals freeze at
 * different checkpoints, so the pin must be at or after the latest freeze.
 */
export async function assertPortalFreezes(
  portals: PortalFreezeReader[],
  snapshot: {
    pinnedCheckpointNumber: CheckpointNumber;
    getCheckpointData(query: { number: CheckpointNumber }): Promise<CheckpointData | undefined>;
  },
  logger: Logger,
): Promise<void> {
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
    const checkpoint = await snapshot.getCheckpointData({ number: checkpointNumber });
    if (!checkpoint?.archive.root.equals(archive)) {
      throw new Error(
        `Portal ${portal.address} froze at checkpoint ${checkpointNumber} with archive ${archive}, but the ` +
          `snapshot's archive at that checkpoint is ${checkpoint?.archive.root ?? 'missing'}.`,
      );
    }
    logger.info(`Portal ${portal.address} froze at checkpoint ${checkpointNumber} with archive ${archive}: matches`);
  }
}
