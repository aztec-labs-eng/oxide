import { Fr } from '@aztec/aztec.js/fields';
import type { FunctionAbi } from '@aztec/stdlib/abi';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { computeContractAddressFromInstance, computeInitializationHash } from '@aztec/stdlib/contract';
import { PublicKeys } from '@aztec/stdlib/keys';

import type { ClaimFpcInputs, FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

import { createPublicClient, http, parseAbi } from 'viem';

/** The constants ClaimFPC's one-shot `configure` binds that oxide can see. The portal and the funder
 *  are NOT among them, so reuse stays legitimate while these hold. */
export interface ClaimFpcEligibility {
  accountRegistry: string;
  domainOwner: string;
}

const REGISTRY_ABI = parseAbi(['function domainOwner() view returns (address)']);

/** Read the eligibility pair off L1. `domainOwner` is mutable storage, so a rotation moves it without
 *  moving the registry address. */
export async function readClaimFpcEligibility(l1RpcUrl: string, accountRegistry: string): Promise<ClaimFpcEligibility> {
  const client = createPublicClient({ transport: http(l1RpcUrl) });
  const domainOwner = await client.readContract({
    address: accountRegistry as `0x${string}`,
    abi: REGISTRY_ABI,
    functionName: 'domainOwner',
  });
  return { accountRegistry, domainOwner };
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

function sameAddress(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();
}

/** Pick the beneficiary for this bringup. The seeded salt's address is reused while every prior bake of it
 *  saw the same eligibility constants; once the registry or its domain owner moved, that ClaimFPC's one-shot
 *  configure is dead, so the salt is bumped until the address is one no retired constants were baked against.
 *  Returns the salt actually used so the caller can persist it. */
export async function resolveFpcBeneficiary(
  inputs: ClaimFpcInputs,
  burns: readonly FpcBeneficiaryBurn[],
  eligibility: ClaimFpcEligibility,
): Promise<{ beneficiary: string; salt: string; bumped: boolean }> {
  let salt = Fr.fromHexString(inputs.salt);
  for (let bumped = false; ; bumped = true) {
    const beneficiary = await deriveClaimFpcAddress({ ...inputs, salt: salt.toString() });
    const prior = burns.filter(b => sameAddress(b.beneficiary, beneficiary));
    const retired = prior.some(
      b =>
        !sameAddress(b.accountRegistry, eligibility.accountRegistry) ||
        !sameAddress(b.domainOwner, eligibility.domainOwner),
    );
    if (!retired) {
      return { beneficiary, salt: salt.toString(), bumped };
    }
    salt = salt.add(Fr.ONE);
  }
}
