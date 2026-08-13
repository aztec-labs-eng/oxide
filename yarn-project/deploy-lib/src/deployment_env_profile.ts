import type { DeploymentEnv } from './state.js';

/**
 * Declarative per-deployment-env capability table. Steps read this instead of branching on deployment env literals, so
 * every behavior difference between the test deployment envs and prod is visible in one place. Behaviors
 * uniform across deployment envs are deliberately not in the profile.
 */
export interface DeploymentEnvProfile {
  deploymentEnv: DeploymentEnv;
  /** Deploy a TestERC20, or bind to a seeded pre-existing mainnet ERC20 (prod: Liquity BOLD). */
  l1Token: 'deploy-test' | 'seeded';
  /** Whether the deployment env deploy provisions the ERC-4337 stack (paymaster, account factory, EntryPoint pin). */
  deploysAccountAbstraction: boolean;
  /** Whether the deployment env deploy stages the off-chain services and the version deploy cuts the resolver
   *  over. account-service is staged only where `deploysAccountAbstraction` also holds. */
  stagesServices: boolean;
  /** Whether the deployment env deploy wires ENS. */
  doesEns: boolean;
  /** Whether the per-version deploy runs the relayer steps (seeded key, relayer host, resolver cutover). */
  requiresRelayer: boolean;
  /** The portal's per-operation FPC funding cut, in underlying base units (decimal string). */
  fpcFundingCut: string;
  /** TEE fleet sizing. `instanceType` is the enclave host EC2 type (the `OXIDE_FLEET_INSTANCE_TYPE` env var
   *  overrides it per deploy). `minCapacity` is applied by 04-register (never before the PCR0 approval);
   *  `maxSize` clamps what any capacity change can reach; `routerCount` is the Fargate router task
   *  count. Capacity beyond the minimum is set by hand (`aws autoscaling set-desired-capacity`).
   *  `drainGraceSeconds` is how long a terminating host stays resolvable for sealed calls already
   *  addressed to it after it stops being advertised: long enough on prod to cover the longest legal
   *  request, short on test deployment envs where a client retry costs nothing. `deregisterSettleSeconds` is the
   *  linger between Cloud Map deregistration and the termination hook release, so router caches (10s
   *  discovery TTL) forget the host before its IP dies; test deployment envs run 0 and accept the race.
   *  `feeJuiceLowThreshold` is the version's fee-juice-low alarm floor, in whole fee juice (base
   *  units / 1e18). */
  teeFleet: {
    instanceType: string;
    minCapacity: number;
    maxSize: number;
    routerCount: number;
    drainGraceSeconds: number;
    deregisterSettleSeconds: number;
    feeJuiceLowThreshold: number;
  };
}

const PROFILES: Record<DeploymentEnv, DeploymentEnvProfile> = {
  dev: {
    deploymentEnv: 'dev',
    l1Token: 'deploy-test',
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
      instanceType: 'c5.xlarge',
      minCapacity: 1,
      maxSize: 4,
      routerCount: 1,
      drainGraceSeconds: 30,
      deregisterSettleSeconds: 0,
      feeJuiceLowThreshold: 10,
    },
  },
  // The parallel rip-it-up account. Mirrors dev's behaviour so the machinery under test is the same
  // one dev runs; it exists to be destroyed and rebuilt, which dev cannot be.
  sandbox: {
    deploymentEnv: 'sandbox',
    l1Token: 'deploy-test',
    deploysAccountAbstraction: true,
    stagesServices: true,
    // No ENS name registered for this env yet. Wildcard name resolution is the only thing that needs
    // one, and nothing else in the sequence reads it — resolver signup and the manifest publish both
    // tolerate its absence — so the rig comes up without it. Flip to true once the name exists and is
    // owned by this env's deployer.
    doesEns: false,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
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
    deploymentEnv: 'staging',
    l1Token: 'deploy-test',
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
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
    deploymentEnv: 'prod',
    l1Token: 'seeded',
    deploysAccountAbstraction: false,
    stagesServices: true,
    doesEns: false,
    requiresRelayer: false,
    fpcFundingCut: '250000000000000000',
    teeFleet: {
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

export function profileFor(deploymentEnv: DeploymentEnv): DeploymentEnvProfile {
  return PROFILES[deploymentEnv];
}
