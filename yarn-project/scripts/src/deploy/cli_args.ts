import { type DeployEnv, parseStringFlag } from '../lib/aws_env.js';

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
export const STEPS = ['build', '01-l1', '02-l2', '03-enclave', '04-register', '05-registry', '06-smoke'] as const;
export type Step = (typeof STEPS)[number];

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
  only?: Step;
  plan: boolean;
  force: boolean;
  yes: boolean;
}

export function parseDeployArgs(args: readonly string[]): DeployArgs {
  const version = requireVersionLabel(requireFlag(args, 'version'));
  const from = parseStringFlag(args, 'from');
  const only = parseStringFlag(args, 'only');
  if (from && only) {
    throw new Error('--from and --only are mutually exclusive.');
  }
  if (from && !STEPS.includes(from as Step)) {
    throw new Error(`unknown --from step '${from}' (one of: ${STEPS.join(', ')}).`);
  }
  if (only && !STEPS.includes(only as Step)) {
    throw new Error(`unknown --only step '${only}' (one of: ${STEPS.join(', ')}).`);
  }
  return {
    version,
    from: from as Step | undefined,
    only: only as Step | undefined,
    plan: args.includes('--plan'),
    force: args.includes('--force'),
    yes: args.includes('--yes'),
  };
}

/** Resolve the ordered step list a {@link DeployArgs} selects. */
export function selectSteps(a: DeployArgs): Step[] {
  if (a.plan) {
    // --plan only covers the steps with a real dry-run (build + L1 + L2).
    return ['build', '01-l1', '02-l2'];
  }
  if (a.only) {
    return [a.only];
  }
  if (a.from) {
    return STEPS.slice(STEPS.indexOf(a.from));
  }
  return [...STEPS];
}

// ── seed ────────────────────────────────────────────────────────────────────

export interface SeedArgs {
  version: string;
  aztecNodeUrl?: string;
  sponsoredFpc?: string;
  rollupVersion?: string;
  plan: boolean;
  force: boolean;
}

export function parseSeedArgs(args: readonly string[]): SeedArgs {
  return {
    version: requireVersionLabel(requireFlag(args, 'version')),
    aztecNodeUrl: parseStringFlag(args, 'aztec-node-url'),
    sponsoredFpc: parseStringFlag(args, 'sponsored-fpc'),
    rollupVersion: parseStringFlag(args, 'rollup-version'),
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

// ── shared step invocation shape ──────────────────────────────────────────────

/** What the orchestrator passes to an in-process step's `run`. Absent → step reads `process.argv`. */
export interface StepOpts {
  env: DeployEnv;
  version?: string;
  force?: boolean;
  plan?: boolean;
}
