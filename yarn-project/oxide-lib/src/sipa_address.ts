import { toBufferBE } from '@aztec-labs/foundation/bigint-buffer';
import { keccak256 } from '@aztec-labs/foundation/crypto/keccak';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

export interface SipaAddressInputs {
  sipaFactory: EthAddress;
  implementation: EthAddress;
  intentHash: Buffer;
  recoveryCommitment: Fr;
  rollupVersion: bigint;
  resweepable: boolean;
  /** Table-based SIPAs commit to this address last. Omit it, or pass `EthAddress.ZERO`, for the four-field
   *  portal-bound args. */
  table?: EthAddress;
}

export function computeSIPAAddress(inputs: SipaAddressInputs): EthAddress {
  if (inputs.recoveryCommitment.toBigInt() >= 1n << 248n) {
    throw new Error('SIPA recovery commitment must fit in 248 bits.');
  }
  if (inputs.intentHash.length !== 32 || inputs.rollupVersion < 0n || inputs.rollupVersion >= 2n ** 256n) {
    throw new Error('SIPA identity requires a 32-byte intent hash and a uint256 rollup version.');
  }
  const table = inputs.table;
  const tableBased = table !== undefined && !table.equals(EthAddress.ZERO);
  const args = Buffer.concat([
    inputs.intentHash,
    inputs.recoveryCommitment.toBuffer(),
    toBufferBE(inputs.rollupVersion, 32),
    toBufferBE(inputs.resweepable ? 1n : 0n, 32),
    ...(tableBased ? [Buffer.concat([Buffer.alloc(12), table.toBuffer()])] : []),
  ]);
  const runtimeLength = args.length + 0x2d;
  const initCode = Buffer.concat([
    Buffer.from([0x61, (runtimeLength >> 8) & 0xff, runtimeLength & 0xff]),
    Buffer.from('3d81600a3d39f3363d3d373d3d3d363d73', 'hex'),
    inputs.implementation.toBuffer(),
    Buffer.from('5af43d82803e903d91602b57fd5bf3', 'hex'),
    args,
  ]);
  return new EthAddress(
    keccak256(
      Buffer.concat([Buffer.from([0xff]), inputs.sipaFactory.toBuffer(), Buffer.alloc(32), keccak256(initCode)]),
    ).subarray(12),
  );
}
