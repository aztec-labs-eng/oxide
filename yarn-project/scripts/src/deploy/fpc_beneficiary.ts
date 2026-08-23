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

/** Refuse a beneficiary whose ClaimFPC is bound to eligibility constants that have since moved.
 *  Reuse under unchanged constants passes silently — a portal-only redeploy does not strand it. */
export function assertFpcBeneficiaryFresh(
  beneficiary: string,
  burns: readonly FpcBeneficiaryBurn[],
  ctx: { deploymentEnv: string; eligibility: ClaimFpcEligibility; acknowledged: boolean },
): void {
  const prior = burns.filter(b => sameAddress(b.beneficiary, beneficiary));
  if (prior.length === 0) {
    return;
  }
  const live = prior.some(
    b =>
      sameAddress(b.accountRegistry, ctx.eligibility.accountRegistry) &&
      sameAddress(b.domainOwner, ctx.eligibility.domainOwner),
  );
  if (live) {
    return;
  }
  const last = prior[prior.length - 1];
  const moved = [
    sameAddress(last.accountRegistry, ctx.eligibility.accountRegistry)
      ? undefined
      : `accountRegistry ${last.accountRegistry ?? '(unrecorded)'} -> ${ctx.eligibility.accountRegistry}`,
    sameAddress(last.domainOwner, ctx.eligibility.domainOwner)
      ? undefined
      : `domainOwner ${last.domainOwner ?? '(unrecorded)'} -> ${ctx.eligibility.domainOwner}`,
  ].filter(Boolean);
  if (ctx.acknowledged) {
    console.error(`WARNING: reusing FPC beneficiary ${beneficiary} across ${moved.join(', ')} — override given.`);
    return;
  }
  throw new Error(
    `FPC beneficiary ${beneficiary} was baked into portal ${last.portal} (version ${last.version}) on ` +
      `'${ctx.deploymentEnv}', and the constants its ClaimFPC binds have since moved: ${moved.join(', ')}. ` +
      `That ClaimFPC's configure is one-shot, so it cannot be rebound, and both OxidePortal.FPC_FUNDER and ` +
      `FPCFunder.L2_BENEFICIARY are immutable, so this pairing cannot be fixed after the broadcast. Seed a new ` +
      `salt (seed --claim-fpc-salt 0x… --force, with the class id and password hash) so 01-l1 derives a fresh ` +
      `counterfactual. Pass --reuse-fpc-beneficiary only to override.`,
  );
}
