import { type ClaimFpcRecord, ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import type { Env } from '@oxide/deploy-lib/state.js';

import { createPublicClient, http, parseAbi } from 'viem';

import type { ClaimFpcManifest } from '../lib/env_manifest.js';
import { type ClaimFpcBinding, bindingFingerprint, resolveClaimFpc } from './claim_fpc.js';

const REGISTRY_ABI = parseAbi(['function domainOwner() view returns (address)']);
const FACTORY_ABI = parseAbi(['function implementation() view returns (address)']);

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
        `FPCFunder can deposit; the binding is published in each concrete deployment's resolver.claimFpc.`,
    );
  }
  return record;
}

export function sharedClaimFpc(record: ClaimFpcRecord): ClaimFpcManifest {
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

export async function requireFpcBeneficiary(env: Env): Promise<string> {
  const state = ResolverState.forEnv(env);
  const record = await state.getClaimFpc();
  if (!record) {
    throw new Error(
      `'${env}' has no ClaimFPC beneficiary. It is derived by the resolver deploy: ` +
        `oxide resolver contracts --env ${env} --only claim-fpc`,
    );
  }
  const live = bindingFingerprint(await readClaimFpcBinding(state));
  if (live !== record.bindingFingerprint) {
    throw new Error(
      `ClaimFPC beneficiary ${record.beneficiary} is stale on '${env}': the env-level constants its ` +
        `ClaimFPC binds have moved since the salt was minted (${record.bindingFingerprint} -> ${live}). ` +
        `Baking it into an immutable FPCFunder now would strand it. Re-run 'oxide resolver contracts ` +
        `--only claim-fpc', which will refuse or rotate.`,
    );
  }
  return record.beneficiary;
}
