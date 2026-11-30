import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { PortalFreezeReader } from '../portal_freeze.js';

/** A portal at a random address, frozen as given or not at all. */
export function testPortal(freeze: { checkpoint: number; archive: Fr } | 'unfrozen'): PortalFreezeReader {
  const frozen = freeze !== 'unfrozen';
  return {
    address: EthAddress.random(),
    isFrozen: () => Promise.resolve(frozen),
    getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(frozen ? freeze.checkpoint : 0)),
    getFreezeArchive: () => Promise.resolve(frozen ? freeze.archive : Fr.ZERO),
  };
}
