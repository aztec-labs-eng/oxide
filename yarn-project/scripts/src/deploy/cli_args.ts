import { type DeploymentEnv, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import type { DeploymentEnvProfile } from '@oxide/deploy-lib/deployment_env_profile.js';

import type { StepDeps } from './steps/deps.js';

/**
 * Pure argument parsing for the per-version deploy orchestrator (`deploy/deploy`). Kept free of the
 * heavy step-module imports so it can be unit-tested in isolation.
 */

/**
 * Validate a version label. It's interpolated into SSM paths and the EC2 host Name tag, so keep it
 * DNS/tag-safe: lowercase [a-z0-9-], starting with a letter, ≤31 chars (e.g. v4).
 */
export function requireVersionLabel(version: string): string {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(version)) {
    throw new Error(`invalid version '${version}': use lowercase [a-z0-9-], starting with a letter (e.g. v4).`);
  }
  return version;
}

/** The full per-version step sequence, in dependency order. */
export const STEPS = [
  'build',
  '01-l1',
  '02-l2',
  '03-enclave-fleet',
  '04-register',
  '05-manifest',
  '06-relayer',
  '07-resolver-cutover',
  '08-fund-subsidies',
  '09-smoke',
] as const;
export type Step = (typeof STEPS)[number];

/** Steps with a real dry-run. `--plan` drops the rest from the selection: they have no dry-run path and would
 *  broadcast, stage or publish for real. */
const PLAN_CAPABLE: readonly Step[] = [
  'build',
  '01-l1',
  '02-l2',
  '05-manifest',
  '06-relayer',
  '07-resolver-cutover',
  '08-fund-subsidies',
];

/** The step sequence a deployment env's profile runs: deployment envs without first-party services skip the relayer
 *  host and the resolver cutover; the manifest publish stays (third parties need the discovery doc).
 *  Subsidy funding mints the TestERC20, so it only runs where the deploy owns the token. */
export function stepsFor(profile: DeploymentEnvProfile): Step[] {
  return STEPS.filter(s => {
    if (s === '06-relayer') {
      return profile.requiresRelayer;
    }
    if (s === '07-resolver-cutover') {
      return profile.stagesServices;
    }
    if (s === '08-fund-subsidies') {
      return profile.l1Token === 'deploy-test';
    }
    return true;
  });
}

function requireFlag(args: readonly string[], name: string): string {
  const v = parseStringFlag(args, name);
  if (!v) {
    throw new Error(`--${name} is required.`);
  }
  return v;
}

// ── deploy ──────────────────────────────────────────────────────────────────

export interface DeployArgs {
  version: string;
  from?: Step;
  to?: Step;
  only?: Step;
  plan: boolean;
  force: boolean;
  yes: boolean;
}

/** Every flag the `deploy` subcommand and its steps read. Anything else is a typo or a retired flag, and fails
 *  before a step runs. */
const DEPLOY_FLAGS: ReadonlySet<string> = new Set([
  '--deployment-env',
  '--version',
  '--from',
  '--to',
  '--only',
  '--plan',
  '--force',
  '--yes',
  '--pricing-config',
  '--verify',
  '--role',
  '--key',
  '--bucket',
  '--cloudfront-distribution-id',
  '--git-sha',
  '--import-l2-token-artifact',
  '--import-l2-broadcaster-artifact',
  '--frozen-notes-refund-vk-sha256',
  '--frozen-deposit-refund-vk-sha256',
  '--unprocessed-deposit-refund-vk-sha256',
  '--preserve-legacy-settlement',
  '--retire-legacy-registrations',
  '--preserve-legacy-registrations',
  '--patch-endpoints',
  '--remove',
]);

export function rejectUnknownFlags(args: readonly string[], known: ReadonlySet<string> = DEPLOY_FLAGS): void {
  const unknown = args.filter(arg => arg.startsWith('--') && !known.has(arg.split('=')[0]));
  if (unknown.length > 0) {
    throw new Error(`unknown flag ${unknown.join(', ')} (accepted: ${[...known].join(', ')}).`);
  }
}

export function parseDeployArgs(args: readonly string[]): DeployArgs {
  rejectUnknownFlags(args);
  const version = requireVersionLabel(requireFlag(args, 'version'));
  const from = parseStringFlag(args, 'from');
  const to = parseStringFlag(args, 'to');
  const only = parseStringFlag(args, 'only');
  if (only && (from || to)) {
    throw new Error('--only is mutually exclusive with --from / --to.');
  }
  if (from && !STEPS.includes(from as Step)) {
    throw new Error(`unknown --from step '${from}' (one of: ${STEPS.join(', ')}).`);
  }
  if (to && !STEPS.includes(to as Step)) {
    throw new Error(`unknown --to step '${to}' (one of: ${STEPS.join(', ')}).`);
  }
  if (only && !STEPS.includes(only as Step)) {
    throw new Error(`unknown --only step '${only}' (one of: ${STEPS.join(', ')}).`);
  }
  if (from && to && STEPS.indexOf(from as Step) > STEPS.indexOf(to as Step)) {
    throw new Error(`--from '${from}' comes after --to '${to}' in the step sequence.`);
  }
  return {
    version,
    from: from as Step | undefined,
    to: to as Step | undefined,
    only: only as Step | undefined,
    plan: args.includes('--plan'),
    force: args.includes('--force'),
    yes: args.includes('--yes'),
  };
}

/** Resolve the ordered step list a {@link DeployArgs} selects, within the profile's sequence.
 *  Explicitly naming a step the profile excludes is an error, not a silent skip. */
export function selectSteps(a: DeployArgs, profile: DeploymentEnvProfile): Step[] {
  const steps = stepsFor(profile);
  const check = (step: Step | undefined, flag: string): void => {
    if (step && !steps.includes(step)) {
      throw new Error(
        `--${flag} '${step}' is not part of the '${profile.deploymentEnv}' step sequence (${steps.join(', ')}).`,
      );
    }
  };
  check(a.only, 'only');
  check(a.from, 'from');
  check(a.to, 'to');
  const start = a.from ? steps.indexOf(a.from) : 0;
  const end = a.to ? steps.indexOf(a.to) : steps.length - 1;
  const selected = a.only ? [a.only] : steps.slice(start, end + 1);
  if (!a.plan) {
    return selected;
  }
  if (a.only && !PLAN_CAPABLE.includes(a.only)) {
    throw new Error(`--only '${a.only}' has no dry-run; --plan covers: ${PLAN_CAPABLE.join(', ')}.`);
  }
  return selected.filter(s => PLAN_CAPABLE.includes(s));
}

// ── seed ────────────────────────────────────────────────────────────────────

export interface SeedArgs {
  version: string;
  aztecNodeUrl?: string;
  rollupVersion?: string;
  relayerKey?: string;
  /** Fee-juice bridge amount (base units). */
  feeJuiceAmount?: string;
  /** Deployment-env ClaimFPC inputs the FPC beneficiary is derived from (all three together). */
  claimFpcClassId?: string;
  claimFpcPasswordHash?: string;
  claimFpcSalt?: string;
  /** The standalone L1 SwapEscrowFactory this version's manifest entry advertises for swap-on-withdraw. */
  swapEscrowFactory?: string;
  plan: boolean;
  force: boolean;
}

export function parseSeedArgs(args: readonly string[]): SeedArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    aztecNodeUrl: parseStringFlag(args, 'aztec-node-url'),
    rollupVersion: parseStringFlag(args, 'rollup-version'),
    relayerKey: parseStringFlag(args, 'relayer-key'),
    feeJuiceAmount: parseStringFlag(args, 'fee-juice-amount'),
    claimFpcClassId: parseStringFlag(args, 'claim-fpc-class-id'),
    claimFpcPasswordHash: parseStringFlag(args, 'claim-fpc-password-hash'),
    claimFpcSalt: parseStringFlag(args, 'claim-fpc-salt'),
    swapEscrowFactory: parseStringFlag(args, 'swap-escrow-factory'),
    plan: args.includes('--plan'),
    force: args.includes('--force'),
  };
}

// ── import ────────────────────────────────────────────────────────────────────

export interface ImportArgs {
  version: string;
  /** Source deployment env whose state is copied in. Validated against the deployment env whitelist by the
   *  subcommand. */
  fromEnv: string;
  /** AWS profile that can read the source deployment env (cross-account); ambient credentials when absent. */
  fromProfile?: string;
  plan: boolean;
  force: boolean;
}

export function parseImportArgs(args: readonly string[]): ImportArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    fromEnv: requireFlag(args, 'from-deployment-env'),
    fromProfile: parseStringFlag(args, 'from-profile'),
    plan: args.includes('--plan'),
    force: args.includes('--force'),
  };
}

// ── teardown ──────────────────────────────────────────────────────────────────

export interface TeardownArgs {
  version: string;
  complete: boolean;
  yes: boolean;
}

export function parseTeardownArgs(args: readonly string[]): TeardownArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    complete: args.includes('--complete'),
    yes: args.includes('--yes'),
  };
}

export interface AdoptFleetArgs {
  version: string;
  /** Import into a scratch state and print the plan; write nothing to AWS or to the state bucket. */
  planOnly: boolean;
}

export function parseAdoptFleetArgs(args: readonly string[]): AdoptFleetArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    planOnly: args.includes('--plan-only'),
  };
}

// ── shared step invocation shape ──────────────────────────────────────────────

/**
 * What the orchestrator passes to an in-process step's `run`. Absent → step reads `process.argv`. `argv` is the
 * argument list the step parses its own flags from; `deps` carries the state repositories and node reads the
 * orchestrator built once.
 */
export interface StepOpts {
  deploymentEnv: DeploymentEnv;
  version?: string;
  force?: boolean;
  plan?: boolean;
  argv?: readonly string[];
  deps?: StepDeps;
}
