import { type Env, parseStringFlag } from '@oxide/deploy-lib/env.js';
import type { EnvProfile } from '@oxide/deploy-lib/env_profile.js';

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

export const STEPS = [
  'portal-contracts',
  'l2-contracts',
  'enclave-fleet',
  'fleet-launch',
  'fund-subsidies',
  'smoke',
] as const;
export type Step = (typeof STEPS)[number];

/** Steps with a real dry-run. `--plan` drops the rest from the selection: they have no dry-run path and would
 *  broadcast, stage or publish for real. */
const PLAN_CAPABLE: readonly Step[] = ['portal-contracts', 'l2-contracts', 'fund-subsidies'];

export function stepsFor(profile: EnvProfile): Step[] {
  return STEPS.filter(s => s !== 'fund-subsidies' || profile.l1Token === 'deploy-test');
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
  only?: Step;
  plan: boolean;
  force: boolean;
  yes: boolean;
}

export interface RegistrarArgs {
  version: string;
  yes: boolean;
}

export function parseRegistrarArgs(args: readonly string[]): RegistrarArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    yes: args.includes('--yes'),
  };
}

export function parseDeployArgs(args: readonly string[]): DeployArgs {
  const version = requireVersionLabel(requireFlag(args, 'version'));
  const only = parseStringFlag(args, 'only');
  for (const gone of ['from', 'to']) {
    if (parseStringFlag(args, gone)) {
      throw new Error(`--${gone} moved to the orchestrator: oxide env apply --env <e> --${gone} <node>.`);
    }
  }
  if (only && !STEPS.includes(only as Step)) {
    throw new Error(`unknown --only step '${only}' (one of: ${STEPS.join(', ')}).`);
  }
  return {
    version,
    only: only as Step | undefined,
    plan: args.includes('--plan'),
    force: args.includes('--force'),
    yes: args.includes('--yes'),
  };
}

/** Resolve the ordered step list a {@link DeployArgs} selects, within the profile's sequence.
 *  Explicitly naming a step the profile excludes is an error, not a silent skip. */
export function selectSteps(a: DeployArgs, profile: EnvProfile): Step[] {
  const steps = stepsFor(profile);
  const check = (step: Step | undefined, flag: string): void => {
    if (step && !steps.includes(step)) {
      throw new Error(`--${flag} '${step}' is not part of the '${profile.env}' step sequence (${steps.join(', ')}).`);
    }
  };
  check(a.only, 'only');
  const selected = a.only ? [a.only] : steps;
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
  /** Fee-juice bridge amount (base units). */
  feeJuiceAmount?: string;
  plan: boolean;
  force: boolean;
}

export function parseSeedArgs(args: readonly string[]): SeedArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    aztecNodeUrl: parseStringFlag(args, 'aztec-node-url'),
    rollupVersion: parseStringFlag(args, 'rollup-version'),
    feeJuiceAmount: parseStringFlag(args, 'fee-juice-amount'),
    plan: args.includes('--plan'),
    force: args.includes('--force'),
  };
}

// ── import ────────────────────────────────────────────────────────────────────

export interface ImportArgs {
  version: string;
  fromEnv: string;
  fromProfile?: string;
  plan: boolean;
  force: boolean;
}

export function parseImportArgs(args: readonly string[]): ImportArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    fromEnv: requireFlag(args, 'from-env'),
    fromProfile: parseStringFlag(args, 'from-profile'),
    plan: args.includes('--plan'),
    force: args.includes('--force'),
  };
}

// ── teardown ──────────────────────────────────────────────────────────────────

export interface TeardownArgs {
  version: string;
  complete: boolean;
  /** Internal mode used by `env destroy`: permits the active last version after quiescing its watcher. */
  environmentDestroy: boolean;
  yes: boolean;
}

export function parseTeardownArgs(args: readonly string[]): TeardownArgs {
  const parsed = {
    version: requireVersionLabel(requireFlag(args, 'version')),
    complete: args.includes('--complete'),
    environmentDestroy: args.includes('--environment-destroy'),
    yes: args.includes('--yes'),
  };
  if (parsed.environmentDestroy && !parsed.complete) {
    throw new Error('--environment-destroy is internal to `oxide env destroy` and requires --complete.');
  }
  return parsed;
}

// ── shared step invocation shape ──────────────────────────────────────────────

/** What the orchestrator passes to an in-process step's `run`. Absent → step reads `process.argv`. */
export interface StepOpts {
  env: Env;
  version?: string;
  force?: boolean;
  plan?: boolean;
  approved?: boolean;
}
