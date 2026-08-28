import { createEthereumChain } from '@aztec/ethereum/chain';
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import {
  PlainWithdrawalExecutorContract,
  assertPlainWithdrawalExecutorBinding,
} from '@oxide/l1-contracts/plain_withdrawal_executor.js';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http } from 'viem';

import {
  type DeploymentEntry,
  loadValidator,
  publishDeploymentEnvManifest,
  validateDeploymentEntry,
} from '../lib/deployment_env_manifest.js';
import { runAsScript } from '../lib/entrypoint.js';
import type { StepOpts } from './cli_args.js';

/**
 * The per-version deploy's deployment-env-manifest step. Publishes one version's deployment tuple to
 * `<deployment-env>.json` under `versions.<version>.current`, rolling the prior current into `history`. The
 * shared read-modify-write + validation + upload + CloudFront invalidation live in
 * {@link publishDeploymentEnvManifest}; this module only assembles the entry.
 *
 * The addresses come from version SSM (written by the earlier deploy steps). The provenance fields
 * the deploy can't read back from chain are derived here (git sha, the two refund VK sha256s); the
 * bucket + CloudFront distribution come from shared SSM. Each is overridable by the matching flag:
 *
 *   --deployment-env dev --version v4 [--git-sha <40-hex>] [--bucket <name>] [--cloudfront-distribution-id <id>]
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

export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? requireFlag('version');
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const key = parseStringFlag(process.argv, 'key') ?? `${deploymentEnv}.json`;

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

  const l1RpcUrl = await state.l1RpcUrl();
  const chain = createEthereumChain([l1RpcUrl], Number(await state.chainId())).chainInfo;
  const client = createPublicClient({ chain, transport: http(l1RpcUrl) });
  const oxideClient = client as unknown as ViemClient;
  if (!entry.plainWithdrawalExecutor) {
    throw new Error('The deployment entry has no PlainWithdrawalExecutor address.');
  }
  const portal = new OxidePortalContract(oxideClient, EthAddress.fromString(entry.portal));
  await assertPlainWithdrawalExecutorBinding(
    new PlainWithdrawalExecutorContract(oxideClient, EthAddress.fromString(entry.plainWithdrawalExecutor)),
    portal,
  );

  validateDeploymentEntry(loadValidator(), entry);

  await publishDeploymentEnvManifest({
    bucket,
    distributionId,
    key,
    label: version,
    mutate: manifest => {
      // Roll the prior current (if any) into history; never delete it (audit trail + rollback context).
      const prior = manifest.versions[version];
      manifest.versions[version] = { current: entry, history: prior ? [prior.current, ...prior.history] : [] };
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
