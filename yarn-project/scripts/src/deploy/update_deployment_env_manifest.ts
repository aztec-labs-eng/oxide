import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type DeploymentEntry,
  type DeploymentEnvManifest,
  type VersionRecord,
  loadValidator,
  publishDeploymentEnvManifest,
  validateDeploymentEntry,
} from '../lib/deployment_env_manifest.js';
import { runAsScript } from '../lib/entrypoint.js';
import type { StepOpts } from './cli_args.js';

/**
 * The per-version deploy's deployment-env-manifest step. Publishes one version's deployment tuple to
 * `<deployment-env>.json` under `versions.<version>.current` and composes `versions.<version>.history`: the
 * deployments a user of this label can hold funds on. The shared read-modify-write + validation + upload +
 * CloudFront invalidation live in {@link publishDeploymentEnvManifest}; this module assembles the entry and
 * rolls the record ({@link rollVersionRecord}).
 *
 * The addresses come from version SSM (written by the earlier deploy steps). The provenance fields
 * the deploy can't read back from chain are derived here (git sha, the two refund VK sha256s); the
 * bucket + CloudFront distribution come from shared SSM. Each is overridable by the matching flag:
 *
 *   --deployment-env dev --version v4 [--git-sha <40-hex>] [--bucket <name>] [--cloudfront-distribution-id <id>]
 *     [--frozen-notes-refund-vk-sha256 <64-hex>] [--frozen-deposit-refund-vk-sha256 <64-hex>]
 *     [--unprocessed-deposit-refund-vk-sha256 <64-hex>]
 *     [--migrate-from <label>]... | [--no-migrate-from]
 *
 * `--migrate-from <label>` (repeatable) copies that label's `current` + `history` into the published label's `history`.
 * A new label published beside a label on the same rollup version must pass `--migrate-from` or `--no-migrate-from`.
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

export interface MigrateFlags {
  migrateFrom: string[];
  noMigrateFrom: boolean;
}

export function parseMigrateFlags(argv: readonly string[]): MigrateFlags {
  const migrateFrom = argv.flatMap((arg, i) => {
    if (arg !== '--migrate-from') {
      return [];
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      throw new Error('--migrate-from requires a value');
    }
    return [value];
  });
  return { migrateFrom, noMigrateFrom: argv.includes('--no-migrate-from') };
}

export function rollVersionRecord(
  manifest: DeploymentEnvManifest,
  entry: DeploymentEntry,
  flags: MigrateFlags,
): VersionRecord {
  const label = entry.version;
  const prior = manifest.versions[label];
  if (flags.migrateFrom.length > 0 && flags.noMigrateFrom) {
    throw new Error('--migrate-from and --no-migrate-from are mutually exclusive.');
  }
  if (prior && flags.noMigrateFrom) {
    throw new Error(`--no-migrate-from applies to a new label only; versions.${label} exists.`);
  }
  if (!prior && flags.migrateFrom.length === 0 && !flags.noMigrateFrom) {
    const siblings = Object.keys(manifest.versions)
      .filter(other => manifest.versions[other].current.rollupVersion === entry.rollupVersion)
      .sort();
    if (siblings.length > 0) {
      throw new Error(
        `versions.${label} is new and ${siblings.join(', ')} already run rollup ${entry.rollupVersion}; ` +
          `pass --migrate-from <label> (repeatable) so users of ${label} can find funds on them, ` +
          'or --no-migrate-from to publish an empty history.',
      );
    }
  }

  const history = prior ? [prior.current, ...prior.history] : [];
  const seen = new Set([entry, ...history].map(e => e.portal.toLowerCase()));
  for (const source of flags.migrateFrom) {
    if (source === label) {
      throw new Error(`--migrate-from ${source} names the label under publish.`);
    }
    const record = manifest.versions[source];
    if (!record) {
      const available = Object.keys(manifest.versions).sort().join(', ') || '(none)';
      throw new Error(`--migrate-from ${source}: versions.${source} does not exist (available: ${available}).`);
    }
    for (const copied of [record.current, ...record.history]) {
      if (copied.rollupVersion !== entry.rollupVersion) {
        throw new Error(
          `--migrate-from ${source}: portal ${copied.portal} runs rollup ${copied.rollupVersion}, ` +
            `${label} runs ${entry.rollupVersion}.`,
        );
      }
      const portal = copied.portal.toLowerCase();
      if (!seen.has(portal)) {
        seen.add(portal);
        history.push(copied);
      }
    }
  }
  return { current: entry, history };
}

export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? requireFlag('version');
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const key = parseStringFlag(process.argv, 'key') ?? `${deploymentEnv}.json`;
  const migrateFlags = parseMigrateFlags(process.argv);

  const bucket = parseStringFlag(process.argv, 'bucket') ?? (await state.deploymentEnvManifestBucket());
  const distributionId =
    parseStringFlag(process.argv, 'cloudfront-distribution-id') ?? (await state.deploymentEnvManifestCloudfrontId());
  const gitSha = parseStringFlag(process.argv, 'git-sha') ?? gitHead();
  const frozenNotesRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-notes-refund-vk-sha256') ?? vkSha256('frozen_notes_refund');
  const frozenDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-deposit-refund-vk-sha256') ?? vkSha256('frozen_deposit_refund');
  const unprocessedDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'unprocessed-deposit-refund-vk-sha256') ?? vkSha256('unprocessed_deposit_refund');

  // The bulk of the entry is the on-chain tuple, read back from version SSM; the rest is provenance.
  // Envs without a first-party relayer publish no relayerAddress (third-party relayers bring their own).
  const tuple = await state.readDeployment({ requireRelayer: profileFor(deploymentEnv).requiresRelayer });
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

  let history: DeploymentEntry[] = [];
  await publishDeploymentEnvManifest({
    bucket,
    distributionId,
    key,
    label: version,
    mutate: manifest => {
      const record = rollVersionRecord(manifest, entry, migrateFlags);
      manifest.versions[version] = record;
      history = record.history;
    },
  });

  console.log(`\nPublished versions.${version}.current to s3://${bucket}/${key}.`);
  console.log(`  history (${history.length}): ${history.map(h => `${h.version}:${h.portal}`).join(', ') || '(empty)'}`);
}

function requireFlag(name: string): string {
  const v = parseStringFlag(process.argv, name);
  if (!v) {
    throw new Error(`Missing required --${name} flag`);
  }
  return v;
}

runAsScript(import.meta.url, run);
