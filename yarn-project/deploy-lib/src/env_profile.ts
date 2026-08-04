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
  /** TEE fleet sizing. `minCapacity` is applied by 04-register (never before the PCR0 approval);
   *  `maxSize` clamps what any capacity change can reach; `routerCount` is the Fargate router task
   *  count. Capacity beyond the minimum is set by hand (`aws autoscaling set-desired-capacity`).
   *  `drainGraceSeconds` is how long a terminating host stays resolvable for sealed calls already
   *  addressed to it after it stops being advertised: long enough on prod to cover the longest legal
   *  request, short on test envs where a client retry costs nothing. `deregisterSettleSeconds` is the
   *  linger between Cloud Map deregistration and the termination hook release, so router caches (10s
   *  discovery TTL) forget the host before its IP dies; test envs run 0 and accept the race.
   *  `feeJuiceLowThreshold` is the version's fee-juice-low alarm floor, in whole fee juice (base
   *  units / 1e18). */
  teeFleet: {
    minCapacity: number;
    maxSize: number;
    routerCount: number;
    drainGraceSeconds: number;
    deregisterSettleSeconds: number;
    feeJuiceLowThreshold: number;
  };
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
    teeFleet: {
      minCapacity: 1,
      maxSize: 2,
      routerCount: 1,
      drainGraceSeconds: 30,
      deregisterSettleSeconds: 0,
      feeJuiceLowThreshold: 10,
    },
  },
  dev: {
    env: 'dev',
    l1Token: 'deploy-test',
    feePayment: 'sponsored',
    selfDrivesL2Blocks: false,
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
    teeFleet: {
      minCapacity: 1,
      maxSize: 4,
      routerCount: 1,
      drainGraceSeconds: 30,
      deregisterSettleSeconds: 0,
      feeJuiceLowThreshold: 10,
    },
  },
  staging: {
    env: 'staging',
    l1Token: 'deploy-test',
    feePayment: 'sponsored',
    selfDrivesL2Blocks: false,
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
    teeFleet: {
      minCapacity: 1,
      maxSize: 4,
      routerCount: 1,
      drainGraceSeconds: 30,
      deregisterSettleSeconds: 0,
      feeJuiceLowThreshold: 10,
    },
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
    teeFleet: {
      minCapacity: 2,
      maxSize: 6,
      routerCount: 2,
      drainGraceSeconds: 240,
      deregisterSettleSeconds: 30,
      feeJuiceLowThreshold: 10,
    },
  },
};

export function profileFor(env: DeployEnv): EnvProfile {
  return PROFILES[env];
}
