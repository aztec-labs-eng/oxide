import { toBufferBE } from '@aztec-labs/foundation/bigint-buffer';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { computeCloneAddress } from './sipa_address.js';

export function computeLegacySIPAAddress(inputs: {
  sipaFactory: EthAddress;
  implementation: EthAddress;
  intentHash: Buffer;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  resweepable: boolean;
}): EthAddress {
  if (inputs.intentHash.length !== 32 || inputs.rollupVersion < 0n || inputs.rollupVersion >= 2n ** 256n) {
    throw new Error('SIPA identity requires a 32-byte intent hash and a uint256 rollup version.');
  }
  const args = Buffer.concat([
    inputs.intentHash,
    inputs.recoveryAddress.toBuffer32(),
    toBufferBE(inputs.rollupVersion, 32),
    toBufferBE(inputs.resweepable ? 1n : 0n, 32),
  ]);
  return computeCloneAddress(inputs.sipaFactory, inputs.implementation, args);
}
