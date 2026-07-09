import type { DeployEnv } from './state.js';

/**
 * Declarative per-env capability table. Steps read this instead of branching on env literals, so
 * every behavior difference between the test envs and prod is visible in one place. Uniform
 * behaviors (the TEE registration flow, registry publish, resolver signup, domainOwner derivation
 * from the `domain-owner-key` secret) are deliberately NOT in the profile.
 */
export interface EnvProfile {
  env: DeployEnv;
  /** Whether the shared-L1 deploy provisions a TestERC20 or the env binds to a seeded, pre-existing
   *  mainnet ERC20 (prod: Liquity BOLD). */
  l1Token: 'deploy-test' | 'seeded';
  /** How L2 txs pay: a SponsoredFPC (test envs) or fee juice bridged from L1 (prod). */
  feePayment: 'sponsored' | 'fee-juice';
  /** Whether waits may self-drive filler L2 blocks. False on a live network where other traffic
   *  advances the chain and filler txs would burn real fees. */
  selfDrivesL2Blocks: boolean;
  /** Whether the env deploy provisions the ERC-4337 stack (OxidePaymaster, OxideAccountFactory,
   *  EntryPoint pin). */
  deploysAccountAbstraction: boolean;
  /** Whether the env deploy stages the off-chain services (account-service / resolver-service). */
  stagesServices: boolean;
  /** Whether the env deploy wires ENS. */
  doesEns: boolean;
  /** Whether the per-version deploy runs the relayer steps (seeded relayer key, relayer host,
   *  resolver cutover). */
  requiresRelayer: boolean;
}

const PROFILES: Record<DeployEnv, EnvProfile> = {
  local: {
    env: 'local',
    l1Token: 'deploy-test',
    feePayment: 'sponsored',
    selfDrivesL2Blocks: true,
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
  },
  dev: {
    env: 'dev',
    l1Token: 'deploy-test',
    feePayment: 'sponsored',
    selfDrivesL2Blocks: true,
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
  },
  staging: {
    env: 'staging',
    l1Token: 'deploy-test',
    feePayment: 'sponsored',
    selfDrivesL2Blocks: true,
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
  },
  prod: {
    env: 'prod',
    l1Token: 'seeded',
    feePayment: 'fee-juice',
    selfDrivesL2Blocks: false,
    deploysAccountAbstraction: false,
    stagesServices: false,
    doesEns: false,
    requiresRelayer: false,
  },
};

export function profileFor(env: DeployEnv): EnvProfile {
  return PROFILES[env];
}
