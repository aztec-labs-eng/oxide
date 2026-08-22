import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../../lib/entrypoint.js';
import { type DeploymentEntry, loadValidator, validateDeploymentEntry } from '../../lib/env_manifest.js';
import type { StepOpts } from '../cli_args.js';
import { publishManifest } from './publish_manifest.js';

/**
 * The per-version deploy's manifest step. Publishes one version's deployment tuple to
 * `<env>.json` under `versions.<version>.current`, rolling the prior current into `history`,
 * and refreshes the `shared` block from SSM in the same write. The render + validation + upload +
 * CloudFront invalidation live in {@link publishManifest}; this module only assembles the entry.
 *
 * The addresses come from version SSM (written by the earlier deploy steps). The provenance fields
 * the deploy can't read back from chain are derived here (git sha, the three refund VK sha256s); the
 * bucket + CloudFront distribution come from shared SSM. Each is overridable by the matching flag:
 *
 *   --env dev --version v4 [--git-sha <40-hex>] [--bucket <name>] [--cloudfront-distribution-id <id>]
 *     [--frozen-notes-refund-vk-sha256 <64-hex>] [--frozen-deposit-refund-vk-sha256 <64-hex>]
 *     [--unprocessed-deposit-refund-vk-sha256 <64-hex>]
 *
 * `relayerAddress` is published when the version has one seeded, and omitted otherwise: the relayer
 * belongs to the resolver unit, so a protocol deploy never requires it.
 */

/** Repo root, resolved from this module's location (scripts/dest/deploy/steps/*.js → up five). */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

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

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? requireFlag('version');
  const state = VersionState.forEnv(env, version);

  const gitSha = parseStringFlag(process.argv, 'git-sha') ?? gitHead();
  const frozenNotesRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-notes-refund-vk-sha256') ?? vkSha256('frozen_notes_refund');
  const frozenDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-deposit-refund-vk-sha256') ?? vkSha256('frozen_deposit_refund');
  const unprocessedDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'unprocessed-deposit-refund-vk-sha256') ?? vkSha256('unprocessed_deposit_refund');

  // The bulk of the entry is the on-chain tuple, read back from version SSM; the rest is provenance.
  const tuple = await state.readDeployment();
  const entry: DeploymentEntry = {
    version,
    gitSha,
    timestamp: new Date().toISOString(),
    ...tuple,
    frozenNotesRefundVkSha256,
    frozenDepositRefundVkSha256,
    unprocessedDepositRefundVkSha256,
  };

  validateDeploymentEntry(loadValidator(), entry);

  await publishManifest({
    env,
    entry,
    key: parseStringFlag(process.argv, 'key'),
    bucket: parseStringFlag(process.argv, 'bucket'),
    distributionId: parseStringFlag(process.argv, 'cloudfront-distribution-id'),
  });
}

function requireFlag(name: string): string {
  const v = parseStringFlag(process.argv, name);
  if (!v) {
    throw new Error(`Missing required --${name} flag`);
  }
  return v;
}

/** The manifest hashes three verification keys the build produces. Missing keys fail the publish after every
 *  broadcast has already happened, which is the worst place to find out. */
export function preconditions(_opts: StepOpts): Precondition[] {
  const circuits = ['frozen_notes_refund', 'frozen_deposit_refund', 'unprocessed_deposit_refund'] as const;
  return [
    {
      name: 'verification-keys-built',
      producedBy: 'build',
      check: () => {
        const missing = circuits.filter(
          c => !existsSync(path.join(REPO_ROOT, 'noir-projects', c, 'target', 'keys', 'vk')),
        );
        return Promise.resolve(missing.length === 0 ? undefined : `no VK for ${missing.join(', ')} — run the build.`);
      },
    },
  ];
}

runAsScript(import.meta.url, run);
