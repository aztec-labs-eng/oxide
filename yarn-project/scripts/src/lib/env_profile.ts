import type { DeployEnv } from './state.js';

/**
 * Declarative per-env capability table. Steps read this instead of branching on env literals, so
 * every behavior difference between the test envs and prod is visible in one place. Behaviors
 * uniform across envs are deliberately not in the profile.
 */
export interface EnvProfile {
  env: DeployEnv;
  /** Deploy a TestERC20, or bind to a seeded pre-existing mainnet ERC20 (prod: Liquity BOLD). */
  l1Token: 'deploy-test' | 'seeded';
  /** How L2 txs pay: a SponsoredFPC, or fee juice bridged from L1. */
  feePayment: 'sponsored' | 'fee-juice';
  /** Whether waits may self-drive filler L2 blocks. False on a live network, where other traffic
   *  advances the chain and filler txs would burn real fees. */
  selfDrivesL2Blocks: boolean;
  /** Whether the env deploy provisions the ERC-4337 stack (paymaster, account factory, EntryPoint pin). */
  deploysAccountAbstraction: boolean;
  /** Whether the env deploy stages the off-chain services and the version deploy cuts the resolver
   *  over. account-service is staged only where `deploysAccountAbstraction` also holds. */
  stagesServices: boolean;
  /** Whether the env deploy wires ENS. */
  doesEns: boolean;
  /** Whether the per-version deploy runs the relayer steps (seeded key, relayer host, resolver cutover). */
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
    stagesServices: true,
    doesEns: false,
    requiresRelayer: false,
  },
};

export function profileFor(env: DeployEnv): EnvProfile {
  return PROFILES[env];
}
