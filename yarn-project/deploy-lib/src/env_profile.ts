import type { Env } from './state.js';

/**
 * Declarative per-env capability table. Steps read this instead of branching on env literals, so
 * every behavior difference between the test envs and prod is visible in one place. Behaviors
 * uniform across envs are deliberately not in the profile.
 */
export interface EnvProfile {
  env: Env;
  /** Deploy a TestERC20, or bind to a seeded pre-existing mainnet ERC20 (prod: DAI). */
  l1Token: 'deploy-test' | 'seeded';
  /** Where `AccountRegistry.domainOwner` comes from. `supplied`: an address handed to the contracts step,
   *  so no key we hold ever has domain authority. `generated`: derived from the env's own hot
   *  `domain-owner-key`, which is only acceptable where the names are disposable. */
  domainOwner: 'supplied' | 'generated';
  /** Whether the resolver-contracts step provisions the ERC-4337 stack (paymaster, account factory,
   *  EntryPoint pin), and the services unit stages account-service. */
  deploysAccountAbstraction: boolean;
  /** Whether the resolver unit wires ENS. */
  doesEns: boolean;
  /** Whether the resolver unit runs a first-party relayer host per version. */
  requiresRelayer: boolean;
  /** The portal's per-operation FPC funding cut, in underlying base units (decimal string). */
  fpcFundingCut: string;
  /** TEE fleet sizing. `instanceType` is the enclave host EC2 type (the `OXIDE_FLEET_INSTANCE_TYPE` env var
   *  overrides it per deploy). `minCapacity` is applied by 04-register (never before the PCR0 approval);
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
    /** Require the account DNS root's complete wildcard-certificate/zone/domain configuration. */
    httpsRequired: boolean;
    instanceType: string;
    minCapacity: number;
    maxSize: number;
    routerCount: number;
    drainGraceSeconds: number;
    deregisterSettleSeconds: number;
    feeJuiceLowThreshold: number;
  };
}

const PROFILES: Record<Env, EnvProfile> = {
  dev: {
    env: 'dev',
    l1Token: 'deploy-test',
    domainOwner: 'generated',
    deploysAccountAbstraction: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
      httpsRequired: false,
      instanceType: 'c5.xlarge',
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
    domainOwner: 'generated',
    deploysAccountAbstraction: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
      httpsRequired: true,
      instanceType: 'c5.xlarge',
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
    domainOwner: 'supplied',
    deploysAccountAbstraction: false,
    doesEns: false,
    requiresRelayer: false,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
      httpsRequired: true,
      instanceType: 'c5.4xlarge',
      minCapacity: 2,
      maxSize: 6,
      routerCount: 2,
      drainGraceSeconds: 240,
      deregisterSettleSeconds: 30,
      feeJuiceLowThreshold: 10,
    },
  },
};

export function profileFor(env: Env): EnvProfile {
  return PROFILES[env];
}
