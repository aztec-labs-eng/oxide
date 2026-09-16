import { Fr } from '@aztec/aztec.js/fields';
import type { FunctionAbi } from '@aztec/stdlib/abi';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { computeContractAddressFromInstance, computeInitializationHash } from '@aztec/stdlib/contract';
import { PublicKeys } from '@aztec/stdlib/keys';

import type { ClaimFpcInputs, FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';
import { readDomainOwner } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

/** The constants ClaimFPC's one-shot `configure` binds that oxide can see. The portal and the funder
 *  are NOT among them, so reuse stays legitimate while these hold. */
export interface ClaimFpcEligibility {
  nameRegistry: string;
  domainOwner: string;
  accountFactory: string;
}

/** Read the eligibility triple off L1. `domainOwner` is mutable storage, so a rotation moves it without
 *  moving the registry address. The factory is the recorded deployment-env handle the manifest publishes. */
export async function readClaimFpcEligibility(
  publicClient: PublicClient,
  nameRegistry: Address,
  accountFactory: string,
): Promise<ClaimFpcEligibility> {
  return { nameRegistry, domainOwner: await readDomainOwner(publicClient, nameRegistry), accountFactory };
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

/**
 * The account factory a beneficiary's ClaimFPC binds, from the recorded burns.
 *
 * One rule for every gate that reads this record: the deploy, the re-notify pass and the publish. Each burn of the
 * beneficiary must carry the field and they must agree. A burn recorded before the field existed is absent
 * evidence, not evidence of the factory the deployment env records now, and burns that disagree are a broken
 * record rather than a choice to make.
 */
export function recordedFactoryOf(burns: readonly FpcBeneficiaryBurn[], beneficiary: string): string {
  const matches = burns.filter(b => sameAddress(b.beneficiary, beneficiary));
  if (matches.length === 0) {
    throw new Error(
      `no recorded FPC burn names beneficiary ${beneficiary}, so nothing says which account factory that ClaimFPC ` +
        'binds. Run 01-l1 for the version, which records the burn.',
    );
  }
  const missing = matches.filter(b => b.accountFactory === undefined).length;
  if (missing > 0) {
    throw new Error(
      `${missing} of ${matches.length} recorded burns of ${beneficiary} carry no accountFactory, so nothing ` +
        'proves which factory that ClaimFPC binds. Run deploy:backfill-fpc-factory to record it from a reading ' +
        "of the FPC's own configuration, or seed a new ClaimFPC salt and re-run 01-l1 --force for the version, " +
        'which records a burn that carries the field.',
    );
  }
  const distinct = [...new Set(matches.map(b => b.accountFactory!.toLowerCase()))];
  if (distinct.length > 1) {
    throw new Error(
      `the recorded burns of ${beneficiary} name more than one accountFactory (${distinct.join(', ')}), which is ` +
        'conflicting evidence. Reconcile the record before you rely on it.',
    );
  }
  return matches[0].accountFactory!;
}

/** Refuse a beneficiary whose ClaimFPC is bound to eligibility constants that have since moved.
 *
 *  A registry or a domain owner is answered by one bake against the live value, because a later record that
 *  predates a field does not withdraw that answer. The factory is not: the publish refuses a record that proves
 *  no single factory, so this gate refuses it too, before 01-l1 broadcasts a version that cannot be published.
 *  Reuse under unchanged constants passes silently — a portal-only redeploy does not strand it.
 *  There is no override: a false refusal costs one re-seed, a wrong override costs a portal redeploy. */
export function assertFpcBeneficiaryFresh(
  beneficiary: string,
  burns: readonly FpcBeneficiaryBurn[],
  ctx: { deploymentEnv: string; eligibility: ClaimFpcEligibility },
): void {
  const prior = burns.filter(b => sameAddress(b.beneficiary, beneficiary));
  if (prior.length === 0) {
    return;
  }
  // The factory follows {@link recordedFactoryOf}, the rule the publish applies, so this gate cannot admit a
  // deployment the publish will refuse. A record that proves no single factory refuses here, before the broadcast.
  const recorded = recordedFactoryOf(burns, beneficiary);
  if (!sameAddress(recorded, ctx.eligibility.accountFactory)) {
    throw new Error(
      `FPC beneficiary ${beneficiary} was baked against accountFactory ${recorded} on '${ctx.deploymentEnv}', and ` +
        `the deployment env now records ${ctx.eligibility.accountFactory}. That ClaimFPC's configure is one-shot, ` +
        'so it cannot follow the factory. Seed a new salt (seed --claim-fpc-salt 0x… --force, with the class id ' +
        'and password hash) so 01-l1 derives a fresh counterfactual.',
    );
  }
  const bound = ['nameRegistry', 'domainOwner'] as const;
  const live = prior.some(b => bound.every(k => sameAddress(b[k], ctx.eligibility[k])));
  if (live) {
    return;
  }
  const last = prior[prior.length - 1];
  const moved = bound
    .filter(k => !sameAddress(last[k], ctx.eligibility[k]))
    .map(k => `${k} ${last[k] ?? '(unrecorded)'} -> ${ctx.eligibility[k]}`);
  throw new Error(
    `FPC beneficiary ${beneficiary} was baked into portal ${last.portal} (version ${last.version}) on ` +
      `'${ctx.deploymentEnv}', and the constants its ClaimFPC binds have since moved: ${moved.join(', ')}. ` +
      `That ClaimFPC's configure is one-shot, so it cannot be rebound, and both OxidePortal.FPC_FUNDER and ` +
      `FPCFunder.L2_BENEFICIARY are immutable, so this pairing cannot be fixed after the broadcast. Seed a new ` +
      `salt (seed --claim-fpc-salt 0x… --force, with the class id and password hash) so 01-l1 derives a fresh ` +
      `counterfactual.`,
  );
}
