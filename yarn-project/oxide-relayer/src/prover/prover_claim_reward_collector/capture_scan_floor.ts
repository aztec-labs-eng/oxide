import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { CheckpointNumber, SlotNumber } from '@aztec/foundation/branded-types';

/**
 * The earliest L1 timestamp at which a FirstProverRecorded event can still matter, read exactly from the rollup.
 *
 * The rollup keeps checkpoint `n`'s log readable while `n <= pending && pending < n + roundaboutSize` (the STFLib
 * gate), and every claim reads one. So the oldest checkpoint a claim can still be built on is
 * `pending - roundaboutSize + 1`, and it is readable by construction. Both reads pin to `atBlock`, so the pending
 * tip and the log come from one state and the gate cannot revert between them.
 *
 * The result is the start of that checkpoint's epoch, not its own slot: a capture below the claimable ones can
 * still set a range boundary when it shares an epoch with them, and such a capture can land as early as the
 * epoch's first slot.
 *
 * A young chain needs no special path: while `pending < roundaboutSize` the oldest readable checkpoint clamps to
 * the genesis checkpoint 0 at slot 0, so the floor is the rollup's genesis time.
 */
export async function oldestRelevantCaptureTimestamp(
  rollup: RollupContract,
  roundaboutSize: number,
  atBlock: bigint,
): Promise<bigint> {
  const [pending, epochDuration] = await Promise.all([
    rollup.getCheckpointNumber({ blockNumber: atBlock }),
    rollup.getEpochDuration(),
  ]);
  const oldest = CheckpointNumber(Math.max(0, pending - roundaboutSize + 1));
  const { slotNumber } = await rollup.getCheckpoint(oldest, { blockNumber: atBlock });
  const epoch = await rollup.getEpochNumberForSlotNumber(slotNumber);
  // The rollup aligns epochs to slot multiples of epochDuration, so the epoch's first slot is this product.
  const epochStartSlot = SlotNumber(Number(epoch) * epochDuration);
  return rollup.getTimestampForSlot(epochStartSlot);
}
