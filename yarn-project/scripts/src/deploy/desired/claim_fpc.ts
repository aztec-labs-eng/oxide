import { Fr } from '@aztec-labs/aztec.js/fields';
import type { FunctionAbi } from '@aztec-labs/stdlib/abi';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeContractAddressFromInstance, computeInitializationHash } from '@aztec-labs/stdlib/contract';
import { PublicKeys } from '@aztec-labs/stdlib/keys';

/** The ClaimFPC class, password hash and salt that fix the FPC beneficiary's address. */
export interface ClaimFpcInputs {
  classId: string;
  passwordHash: string;
  salt: string;
}

/** Only `name` and `parameters` feed `computeInitializationHash`; the ABI is not loaded from an artifact. */
const CLAIM_FPC_CONSTRUCTOR = {
  name: 'constructor',
  parameters: [{ name: 'password_hash', type: { kind: 'field' }, visibility: 'private' }],
} as unknown as FunctionAbi;

/** The universal-deploy (zero deployer, default keys) ClaimFPC address for `(classId, passwordHash, salt)`. */
export async function deriveClaimFpcAddress(inputs: ClaimFpcInputs): Promise<string> {
  const classId = Fr.fromHexString(inputs.classId);
  const initializationHash = await computeInitializationHash(CLAIM_FPC_CONSTRUCTOR, [
    Fr.fromHexString(inputs.passwordHash),
  ]);
  const address = await computeContractAddressFromInstance({
    version: 2,
    salt: Fr.fromHexString(inputs.salt),
    deployer: AztecAddress.ZERO,
    originalContractClassId: classId,
    initializationHash,
    immutablesHash: Fr.ZERO,
    publicKeys: PublicKeys.default(),
  });
  return address.toString();
}
