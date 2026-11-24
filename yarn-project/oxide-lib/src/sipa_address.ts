import { toBufferBE } from '@aztec-labs/foundation/bigint-buffer';
import { keccak256 } from '@aztec-labs/foundation/crypto/keccak';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

export interface SipaAddressInputs {
  sipaFactory: EthAddress;
  implementation: EthAddress;
  intentHash: Buffer;
  recoveryCommitment: Fr;
  resweepable: boolean;
}

export function computeSIPAAddress(inputs: SipaAddressInputs): EthAddress {
  if (inputs.recoveryCommitment.toBigInt() >= 1n << 248n) {
    throw new Error('SIPA recovery commitment must fit in 248 bits.');
  }
  if (inputs.intentHash.length !== 32) {
    throw new Error('SIPA identity requires a 32-byte intent hash.');
  }
  const args = Buffer.concat([
    inputs.intentHash,
    inputs.recoveryCommitment.toBuffer(),
    toBufferBE(inputs.resweepable ? 1n : 0n, 32),
  ]);
  return computeCloneAddress(inputs.sipaFactory, inputs.implementation, args);
}

/** The create2 address of an OpenZeppelin clone of `implementation` with immutable `args` and a zero salt. */
export function computeCloneAddress(factory: EthAddress, implementation: EthAddress, args: Buffer): EthAddress {
  const runtimeLength = args.length + 0x2d;
  const initCode = Buffer.concat([
    Buffer.from([0x61, (runtimeLength >> 8) & 0xff, runtimeLength & 0xff]),
    Buffer.from('3d81600a3d39f3363d3d373d3d3d363d73', 'hex'),
    implementation.toBuffer(),
    Buffer.from('5af43d82803e903d91602b57fd5bf3', 'hex'),
    args,
  ]);
  return new EthAddress(
    keccak256(Buffer.concat([Buffer.from([0xff]), factory.toBuffer(), Buffer.alloc(32), keccak256(initCode)])).subarray(
      12,
    ),
  );
}
