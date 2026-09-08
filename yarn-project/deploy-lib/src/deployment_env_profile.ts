import type { DeploymentEnv } from './state.js';

/**
 * Declarative per-deployment-env capability table. Steps read this instead of branching on deployment env literals, so
 * every behavior difference between the test deployment envs and prod is visible in one place. Behaviors
 * uniform across deployment envs are deliberately not in the profile.
 */
export interface DeploymentEnvProfile {
  deploymentEnv: DeploymentEnv;
  awsAccountId: string;
  /** Deploy a TestERC20, or bind to a seeded pre-existing mainnet ERC20 (prod: DAI). */
  l1Token: 'deploy-test' | 'seeded';
  /** Whether the deployment env deploy provisions the sponsorship paymaster. The account factory and the
   *  EntryPoint pin are unconditional: every account the deploy provisions is a 4337 account that pins the
   *  canonical EntryPoint. */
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
  /** The registration fee schedule the RegistrationController is deployed with, in fee-token base units (decimal
   *  strings). `fee` is the WHOLE fee a registration is charged: the sweeping SIPA's relayer cut comes out of it
   *  and the FPC funder takes the rest, so it must clear that cut or every registration reverts. `min` is what has
   *  to bridge after it.
   *
   *  One schedule on every deployment env, so the test envs exercise the arithmetic a real registrant meets rather
   *  than a scaled-down version of it. */
  registrationSchedule: { min: string; fee: string };
  /** Whether a deploy has to restate the schedule on the command line. Prod does: real money, so the operator types
   *  the numbers and the profile is what checks the typing — a flag that disagrees with it is refused. */
  requiresExplicitRegistrationSchedule: boolean;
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

/**
 * The registration fee schedule, identical on every deployment env. 5.00 is charged in total: the registration SIPA
 * implementation's `REGISTRATION_SWEEP_FEE` (0.50) is the relayer's cut, paid through the Pool, and the FPC funder
 * takes the remaining 4.50. 10.00 has to bridge on top, so a registration at the floor deposits 15.00 — of which the
 * portal's own FPC funding cut then takes 0.25, crediting 9.75 on L2.
 *
 * The relayer's cut is the floor under the whole fee, signed terms included: `RegistrationController._checkPayment`
 * refuses a fee below it, and `01-l1` refuses a controller that charges less than the implementation it deploys
 * beside. So the operator may waive its own 4.50, never the 0.50.
 */
const REGISTRATION_SCHEDULE = { min: '10000000000000000000', fee: '5000000000000000000' } as const;

const PROFILES: Record<DeploymentEnv, DeploymentEnvProfile> = {
  dev: {
    deploymentEnv: 'dev',
    awsAccountId: '694559095512',
    l1Token: 'deploy-test',
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    registrationSchedule: REGISTRATION_SCHEDULE,
    requiresExplicitRegistrationSchedule: false,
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
    deploymentEnv: 'staging',
    awsAccountId: '469938015483',
    l1Token: 'deploy-test',
    deploysAccountAbstraction: true,
    stagesServices: true,
    doesEns: true,
    requiresRelayer: true,
    fpcFundingCut: '250000000000000000',
    registrationSchedule: REGISTRATION_SCHEDULE,
    requiresExplicitRegistrationSchedule: false,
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
    deploymentEnv: 'prod',
    awsAccountId: '432342420910',
    l1Token: 'seeded',
    deploysAccountAbstraction: false,
    stagesServices: true,
    doesEns: false,
    requiresRelayer: false,
    fpcFundingCut: '250000000000000000',
    registrationSchedule: REGISTRATION_SCHEDULE,
    // Real money: a prod deploy must pass --registration-min and --registration-fee matching the schedule above, so
    // the numbers are restated deliberately rather than inherited by running the same command as a test env.
    requiresExplicitRegistrationSchedule: true,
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

export function profileFor(deploymentEnv: DeploymentEnv): DeploymentEnvProfile {
  return PROFILES[deploymentEnv];
}
