import { createHash } from 'node:crypto';
import { Fr } from '@aztec/aztec.js/fields';
import type { FunctionAbi } from '@aztec/stdlib/abi';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { computeContractAddressFromInstance, computeInitializationHash } from '@aztec/stdlib/contract';
import { PublicKeys } from '@aztec/stdlib/keys';

// ClaimFPC is deployed by the wallet team; its artifact is not in this repository.
// Match the constructor ABI used by their counterfactual address calculation.
const CLAIM_FPC_CONSTRUCTOR = {
  name: 'constructor',
  parameters: [{ name: 'password_hash', type: { kind: 'field' }, visibility: 'private' }],
} as unknown as FunctionAbi;

export function claimFpcSalt(bridgeId: string): string {
  if (!/^brg-[a-z0-9-]+$/.test(bridgeId)) throw new Error('Invalid bridge ID for ClaimFPC salt');
  const digest = createHash('sha256').update(`oxide:claim-fpc:salt:v1:${bridgeId}`, 'utf8').digest();
  return Fr.fromBufferReduce(digest).toString();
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
  const classId = process.env.CORE_CLAIM_FPC_CLASS_ID ?? '';
  const passwordHash = process.env.CORE_CLAIM_FPC_PASSWORD_HASH ?? '';
  const salt = claimFpcSalt(bridgeId);
  const beneficiary = await deriveClaimFpcAddress({ classId, passwordHash, salt });
  console.log(JSON.stringify({ bridgeId, beneficiary, classId, salt }));
}
