import { readFileSync } from 'node:fs';

import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import type { FunctionAbi } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeContractAddressFromInstance, computeInitializationHash } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

import { parseJson } from '../lib/commands.js';
import { unitSalt } from '../lib/unit_salt.js';
import { parseSeedDocument, seedFile } from './parse_bridge_seed.js';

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

// Prints the ClaimFPC address that a bridge's checked-in seed names, for the wallet team to deploy.
export async function deriveClaimFpcAddressCommand(args: string[]): Promise<void> {
  if (args.length !== 2) throw new Error('usage: derive_claim_fpc_address ENVIRONMENT BRIDGE_ID');
  const [environment, bridgeId] = args;
  const { claimFpc } = parseSeedDocument(parseJson(readFileSync(seedFile(environment, bridgeId)), 'bridge seed'));
  const beneficiary = await deriveClaimFpcAddress(claimFpc);
  console.log(JSON.stringify({ bridgeId, beneficiary, ...claimFpc }));
}

// Prints the password hash for a bridge seed. It reads the password from BRIDGE_CLAIM_FPC_PASSWORD, so the password
// stays out of the shell history.
export async function claimFpcPasswordHashCommand(args: string[]): Promise<void> {
  if (args.length !== 0) throw new Error('usage: BRIDGE_CLAIM_FPC_PASSWORD=... claim_fpc_password_hash');
  console.log(await claimFpcPasswordHash(process.env.BRIDGE_CLAIM_FPC_PASSWORD ?? ''));
}
