import { type ClaimFpcRecord, ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import { createPublicClient, http, parseAbi } from 'viem';

import type { SharedClaimFpc } from '../lib/env_manifest.js';

import { type ClaimFpcBinding, bindingFingerprint, resolveClaimFpc } from './claim_fpc.js';

/** The AWS + chain reads behind the ClaimFPC block, kept out of `claim_fpc.ts` so the
 *  mint/reuse/rotate rule stays unit-testable without either. */

const REGISTRY_ABI = parseAbi(['function domainOwner() view returns (address)']);
const FACTORY_ABI = parseAbi(['function implementation() view returns (address)']);

/**
 * The live values of everything ClaimFPC's one-shot `configure` binds. The factory implementation is
 * read off L1 because it only moves when the factory is redeployed, which on prod is a third party's
 * decision and moves nothing of oxide's.
 */
export async function readClaimFpcBinding(state: ResolverState): Promise<ClaimFpcBinding> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error(`'${state.env}' has no resolver contracts recorded — run 'oxide resolver contracts' first.`);
  }
  const accountFactory = contracts.accountFactory as `0x${string}`;
  const [chainId, l1RpcUrl, domainOwner] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    settledDomainOwner(state, contracts.accountRegistry as `0x${string}`),
  ]);
  const client = createPublicClient({ transport: http(l1RpcUrl) });
  const accountFactoryImplementation = await client.readContract({
    address: accountFactory,
    abi: FACTORY_ABI,
    functionName: 'implementation',
  });
  return {
    chainId,
    accountRegistry: contracts.accountRegistry,
    accountFactory,
    accountFactoryImplementation,
    domainOwner,
  };
}

/**
 * The owner ClaimFPC will bind, which is the one at `configure` time and so after any handover — not the
 * live `domainOwner()`. Fingerprinting the settled value is what stops `resolver apply`'s transfer from
 * invalidating a beneficiary minted before it.
 */
async function settledDomainOwner(state: ResolverState, accountRegistry: `0x${string}`): Promise<string> {
  const [transferTo, supplied] = await Promise.all([state.getDomainOwnerTransferTo(), state.suppliedDomainOwner()]);
  if (transferTo) {
    return transferTo;
  }
  if (supplied) {
    return supplied;
  }
  const client = createPublicClient({ transport: http(await state.l1RpcUrl()) });
  return client.readContract({ address: accountRegistry, abi: REGISTRY_ABI, functionName: 'domainOwner' });
}

/**
 * Settle the env's ClaimFPC block, writing it only when it moved. Runs at `publish-contracts` because
 * that is exactly when every constant it fingerprints has been deployed and recorded.
 */
export async function mintOrCheckClaimFpc(state: ResolverState, rotate: boolean): Promise<ClaimFpcRecord> {
  const [existing, inputs, binding] = await Promise.all([
    state.getClaimFpc(),
    state.claimFpcInputs(),
    readClaimFpcBinding(state),
  ]);
  const decision = await resolveClaimFpc({ existing, inputs, binding, rotate, env: state.env });
  if (decision.action !== 'reuse') {
    await state.writeClaimFpc(decision.record);
  }
  const { record } = decision;
  console.error(
    `ClaimFPC ${decision.action}: beneficiary=${record.beneficiary} salt=${record.salt} ` +
      `(${record.saltSource}) epoch=${record.epoch}` +
      (decision.action === 'rotate' ? ` — moved: ${decision.moved.join(', ')}` : ''),
  );
  if (decision.action !== 'reuse') {
    console.error(
      `  zkmoney must deploy a ClaimFPC at ${record.beneficiary} and configure it before this env's ` +
        `FPCFunder can deposit; the address is published in the manifest's shared.claimFpc.`,
    );
  }
  return record;
}

/** The publishable half of the record. The password hash never leaves oxide. */
export function sharedClaimFpc(record: ClaimFpcRecord): SharedClaimFpc {
  return {
    classId: record.classId,
    salt: record.salt,
    beneficiary: record.beneficiary,
    epoch: record.epoch,
    bindingFingerprint: record.bindingFingerprint,
    domainOwner: record.binding.domainOwner,
    accountFactoryImplementation: record.binding.accountFactoryImplementation,
  };
}

/**
 * The beneficiary a version's FPCFunder should bake, re-checked against the live constants. The resolver
 * deploy already gated this at mint time; the check runs again because a version deploy can land long
 * after, and `FPCFunder.L2_BENEFICIARY` is immutable — a stale value is unrecoverable once broadcast.
 */
export async function requireFpcBeneficiary(env: Env): Promise<string> {
  const state = ResolverState.forEnv(env);
  const record = await state.getClaimFpc();
  if (!record) {
    throw new Error(
      `'${env}' has no ClaimFPC beneficiary. It is derived by the resolver deploy: ` +
        `oxide resolver contracts --env ${env} --only publish-contracts`,
    );
  }
  const live = bindingFingerprint(await readClaimFpcBinding(state));
  if (live !== record.bindingFingerprint) {
    throw new Error(
      `ClaimFPC beneficiary ${record.beneficiary} is stale on '${env}': the env-level constants its ` +
        `ClaimFPC binds have moved since the salt was minted (${record.bindingFingerprint} -> ${live}). ` +
        `Baking it into an immutable FPCFunder now would strand it. Re-run 'oxide resolver contracts ` +
        `--only publish-contracts', which will refuse or rotate.`,
    );
  }
  return record.beneficiary;
}
