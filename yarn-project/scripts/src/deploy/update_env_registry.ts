import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../lib/aws_env.js';
import { runAsScript } from '../lib/entrypoint.js';
import { profileFor } from '../lib/env_profile.js';
import {
  type BuildProvenance,
  type DeploymentEntry,
  loadValidator,
  publishEnvRegistry,
  validateDeploymentEntry,
} from '../lib/env_registry.js';
import { VersionState } from '../lib/state.js';
import type { StepOpts } from './cli_args.js';

/**
 * The per-version deploy's env-registry step. Publishes one version's deployment tuple to
 * `<env>.json` under `versions.<version>.current`, rolling the prior current into `history`. The
 * shared read-modify-write + validation + upload + CloudFront invalidation live in
 * {@link publishEnvRegistry}; this module only assembles the entry.
 *
 * The addresses come from version SSM (written by the earlier deploy steps). The provenance fields the
 * deploy can't read back from chain are derived here (git sha, the refund VK sha256s, the toolchain
 * versions) or read from version SSM (the enclave build's inputs, written by 03-enclave); the bucket +
 * CloudFront distribution come from shared SSM. Each is overridable by the matching flag:
 *
 *   --env dev --version v4 [--git-sha <40-hex>] [--bucket <name>] [--cloudfront-distribution-id <id>]
 *     [--frozen-notes-refund-vk-sha256 <64-hex>] [--frozen-deposit-refund-vk-sha256 <64-hex>]
 *     [--unprocessed-deposit-refund-vk-sha256 <64-hex>]
 */

/** Repo root, resolved from this module's location (scripts/dest/deploy/*.js → up four). */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** sha256 (hex) of a built refund verification key, for clients to confirm the on-chain
 *  verifier was generated from the shipped circuit. */
function vkSha256(circuit: 'frozen_notes_refund' | 'frozen_deposit_refund' | 'unprocessed_deposit_refund'): string {
  const vkPath = path.join(REPO_ROOT, 'noir-projects', circuit, 'target', 'keys', 'vk');
  let buf: Buffer;
  try {
    buf = readFileSync(vkPath);
  } catch {
    throw new Error(`VK not found at ${vkPath} — run the build first.`);
  }
  return createHash('sha256').update(buf).digest('hex');
}

/** The deployed commit. */
function gitHead(): string {
  return execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']).toString().trim();
}

/** Tools whose version shapes the deployed artifacts. `bb` and `nargo` build the circuits and the
 *  generated verifiers; `forge` builds the L1 tuple; `aztec` pins the L2 stack. */
const TOOLCHAIN: readonly (readonly [string, readonly string[]])[] = [
  ['aztec', ['--version']],
  ['forge', ['--version']],
  ['nargo', ['--version']],
  ['bb', ['--version']],
  ['node', ['--version']],
];

/**
 * Version strings as each tool reports them, collapsed to one line. A tool that isn't on PATH is
 * omitted rather than fatal — a deploy that got this far already built with whatever it had, and a
 * partial record beats none.
 */
function toolchainVersions(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [tool, args] of TOOLCHAIN) {
    try {
      const raw = execFileSync(tool, [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const first = raw.trim().split('\n')[0]?.trim();
      if (first) {
        out[tool] = first;
      }
    } catch {
      // not installed, or refused to report a version
    }
  }
  return out;
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`update_env_registry: requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  const version = opts?.version ?? requireFlag('version');
  const state = VersionState.forEnv(env, version);
  const key = parseStringFlag(process.argv, 'key') ?? `${env}.json`;

  const bucket = parseStringFlag(process.argv, 'bucket') ?? (await state.envRegistryBucket());
  const distributionId =
    parseStringFlag(process.argv, 'cloudfront-distribution-id') ?? (await state.envRegistryCloudfrontId());
  const gitSha = parseStringFlag(process.argv, 'git-sha') ?? gitHead();
  const frozenNotesRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-notes-refund-vk-sha256') ?? vkSha256('frozen_notes_refund');
  const frozenDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-deposit-refund-vk-sha256') ?? vkSha256('frozen_deposit_refund');
  const unprocessedDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'unprocessed-deposit-refund-vk-sha256') ?? vkSha256('unprocessed_deposit_refund');

  // The bulk of the entry is the on-chain tuple, read back from version SSM; the rest is provenance.
  // Envs without a first-party relayer publish no relayerAddress (third-party relayers bring their own).
  const tuple = await state.readDeployment({ requireRelayer: profileFor(env).requiresRelayer });

  // The enclave build's inputs come from 03-enclave via SSM; the toolchain is read off this machine,
  // which is also the one that built the contracts and circuits. Absent on versions deployed before
  // either was recorded, so publish `provenance` only when there is something in it.
  const enclaveBuild = await state.getBuildProvenance();
  const toolchain = toolchainVersions();
  const provenance: BuildProvenance = {
    ...(enclaveBuild ? { enclaveBuild } : {}),
    ...(Object.keys(toolchain).length > 0 ? { toolchain } : {}),
  };

  const entry: DeploymentEntry = {
    version,
    gitSha,
    timestamp: new Date().toISOString(),
    ...tuple,
    frozenNotesRefundVkSha256,
    frozenDepositRefundVkSha256,
    unprocessedDepositRefundVkSha256,
    ...(Object.keys(provenance).length > 0 ? { provenance } : {}),
  };

  validateDeploymentEntry(loadValidator(), entry);

  await publishEnvRegistry({
    bucket,
    distributionId,
    key,
    label: version,
    mutate: registry => {
      // Roll the prior current (if any) into history; never delete it (audit trail + rollback context).
      const prior = registry.versions[version];
      registry.versions[version] = { current: entry, history: prior ? [prior.current, ...prior.history] : [] };
    },
  });

  console.log(`\nPublished versions.${version}.current to s3://${bucket}/${key}.`);
}

function requireFlag(name: string): string {
  const v = parseStringFlag(process.argv, name);
  if (!v) {
    throw new Error(`Missing required --${name} flag`);
  }
  return v;
}

runAsScript(import.meta.url, run);
