import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import type { FunctionAbi } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeContractAddressFromInstance, computeInitializationHash } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { deployEnvironment } from '../lib/environment.js';
import { unitSalt } from '../lib/unit_salt.js';

// ClaimFPC is deployed by the wallet team; its artifact is not in this repository.
// Match the constructor ABI used by their counterfactual address calculation.
const CLAIM_FPC_CONSTRUCTOR = {
  name: 'constructor',
  parameters: [{ name: 'password_hash', type: { kind: 'field' }, visibility: 'private' }],
} as unknown as FunctionAbi;

// ClaimFPC's `password_hash_of`: the password as a str<31>, zero-filled to 31 bytes and read
// big-endian as one field (FieldCompressedString), then poseidon2-hashed.
export function claimFpcPasswordBytes(password: string): Buffer {
  const bytes = Buffer.from(password, 'utf8');
  if (!/^[\x20-\x7e]+$/.test(password) || bytes.length > 31) {
    throw new Error('ClaimFPC password must be 1 to 31 printable ASCII characters');
  }
  return bytes;
}

export async function claimFpcPasswordHash(password: string): Promise<string> {
  const packed = Buffer.alloc(32);
  claimFpcPasswordBytes(password).copy(packed, 1);
  return (await poseidon2Hash([Fr.fromBuffer(packed)])).toString();
}

export function claimFpcSalt(environment: string, bridgeId: string): string {
  return unitSalt('claim-fpc', environment, 'bridge', bridgeId);
}

export async function deriveClaimFpcAddress(inputs: {
  classId: string;
  passwordHash: string;
  salt: string;
}): Promise<string> {
  const bytes32 = /^0x[a-fA-F0-9]{64}$/;
  if (!bytes32.test(inputs.classId) || !bytes32.test(inputs.passwordHash) || !bytes32.test(inputs.salt)) {
    throw new Error('ClaimFPC class ID, password hash, and salt must each be 32-byte hex values');
  }
  let classId: Fr;
  let passwordHash: Fr;
  let salt: Fr;
  try {
    classId = Fr.fromHexString(inputs.classId);
    passwordHash = Fr.fromHexString(inputs.passwordHash);
    salt = Fr.fromHexString(inputs.salt);
  } catch {
    throw new Error('ClaimFPC class ID, password hash, and salt must be valid Aztec field values');
  }
  if (classId.isZero()) throw new Error('ClaimFPC class ID must be nonzero');
  const initializationHash = await computeInitializationHash(CLAIM_FPC_CONSTRUCTOR, [passwordHash]);
  const address = await computeContractAddressFromInstance({
    version: 2,
    salt,
    deployer: AztecAddress.ZERO,
    originalContractClassId: classId,
    initializationHash,
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
  });
  return address.toString();
}

export async function deriveClaimFpcAddressCommand(args: string[]): Promise<void> {
  if (args.length !== 1) throw new Error('usage: derive_claim_fpc_address BRIDGE_ID');
  const bridgeId = args[0]!;
  const classId = process.env.BRIDGE_CLAIM_FPC_CLASS_ID ?? '';
  const passwordHash = await claimFpcPasswordHash(process.env.BRIDGE_CLAIM_FPC_PASSWORD ?? '');
  const salt = claimFpcSalt(deployEnvironment().name, bridgeId);
  const beneficiary = await deriveClaimFpcAddress({ classId, passwordHash, salt });
  console.log(JSON.stringify({ bridgeId, beneficiary, classId, salt }));
}
