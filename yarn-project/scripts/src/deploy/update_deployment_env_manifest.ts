import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState, ccipGatewayUrl, manifestV4UrlFrom } from '@oxide/deploy-lib/deployment_env_state.js';
import { type VersionDeployment, VersionState } from '@oxide/deploy-lib/state.js';
import { RELAYER_PROTOCOL, RESOLVER_PROTOCOL } from '@oxide/oxide-lib/manifest_protocols.js';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  type DeploymentEntry,
  type DeploymentEnvManifest,
  type SharedConfig,
  loadValidator,
  publishDeploymentEnvManifest,
  readSharedConfig,
  validateDeploymentEntry,
} from '../lib/deployment_env_manifest.js';
import {
  type Deployment,
  type DeploymentEnvManifestV4,
  ENTRY_SCHEMA_VERSION,
  type Protocols,
  backfillDeployments,
  defaultClients,
  emptyManifestV4,
  patchEndpoints,
  publishDeploymentEnvManifestV4,
  readObjectJson,
  removeDeployment,
  upsertDeployment,
  v4KeyFor,
  validateDeployment,
  validateManifestV4,
} from '../lib/deployment_env_manifest_v4.js';
import { runAsScript } from '../lib/entrypoint.js';
import type { StepOpts } from './cli_args.js';

/**
 * The per-version deploy's deployment-env-manifest step. Publishes one version's deployment to
 * `<deployment-env>.v4.json` (schema 4: one self-contained entry per portal, upsert by portal). `--legacy` also
 * publishes `<deployment-env>.json` (schema 3: `versions.<label>.current`, prior current rolled into `history`) from
 * the same SSM read; it is the rollback output for one release. The v4 document also has maintenance modes; `--plan`
 * reads, mutates a copy, validates and prints the diff without writing.
 *
 *   --deployment-env dev --version v4 [--plan] [--legacy] [--git-sha <40-hex>] [--bucket <name>] [--cloudfront-distribution-id <id>]
 *     [--frozen-notes-refund-vk-sha256 <64-hex>] [--frozen-deposit-refund-vk-sha256 <64-hex>]
 *     [--unprocessed-deposit-refund-vk-sha256 <64-hex>]
 *   --deployment-env dev --version v4 --backfill --label <l>...      copy the v3 entries of the named labels into v4
 *   --deployment-env dev --version v4 --patch-endpoints              rewrite both endpoint URLs on every v4 entry from SSM
 *   --deployment-env dev --version v4 --remove <portal>              retire a v4 entry
 *
 * The maintenance modes read `--version` only because the orchestrator requires it. A v4 entry takes its env
 * handles from SSM (`readSharedConfig`) and its protocol versions from the constants of the deployed tree; `--backfill`
 * still reads the v3 document and maps an env published before the registry split (one `accountRegistry`) to both
 * registry fields with the pre-split protocol version.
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

export type ManifestMode =
  | { mode: 'publish'; legacy: boolean }
  | { mode: 'backfill'; labels: string[] }
  | { mode: 'patch-endpoints' }
  | { mode: 'remove'; portal: string };

export function parseManifestMode(argv: readonly string[]): ManifestMode {
  const modes: ManifestMode[] = [];
  const legacy = argv.includes('--legacy');
  if (argv.includes('--backfill')) {
    const labels = argv.flatMap((arg, i) =>
      arg === '--label' && argv[i + 1] && !argv[i + 1].startsWith('--') ? [argv[i + 1]] : [],
    );
    if (labels.length === 0) {
      throw new Error('--backfill requires --label <label> (repeatable): the v3 labels to copy.');
    }
    modes.push({ mode: 'backfill', labels });
  }
  if (argv.includes('--patch-endpoints')) {
    modes.push({ mode: 'patch-endpoints' });
  }
  if (argv.includes('--remove')) {
    const portal = argv[argv.indexOf('--remove') + 1];
    if (!portal || portal.startsWith('--')) {
      throw new Error('--remove requires a portal address.');
    }
    modes.push({ mode: 'remove', portal });
  }
  if (modes.length > 1) {
    throw new Error(`use one of --backfill, --patch-endpoints, --remove (got ${modes.map(m => m.mode).join(', ')}).`);
  }
  if (legacy && modes.length > 0) {
    throw new Error('--legacy applies to a publish only.');
  }
  return modes[0] ?? { mode: 'publish', legacy };
}

const REQUIRED_TUPLE_FIELDS: readonly [keyof VersionDeployment, string][] = [
  ['operationExecutor', 'operation-executor'],
  ['fpcFunder', 'fpc-funder'],
  ['fpcBeneficiary', 'fpc-beneficiary'],
  ['fpcBeneficiarySalt', 'fpc-beneficiary-salt'],
];

export function composeDeployment(input: {
  tuple: VersionDeployment;
  shared: SharedConfig;
  protocols: Protocols;
  registrationController?: string;
  deploymentEnv: string;
  label: string;
  gitSha: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  now: string;
}): Deployment {
  for (const [key, param] of REQUIRED_TUPLE_FIELDS) {
    if (!input.tuple[key]) {
      throw new Error(
        `no ${key} for '${input.label}': /oxide/${input.deploymentEnv}/versions/${input.label}/${param} is unset; ` +
          'run the deploy step that writes it before 05-manifest.',
      );
    }
  }
  const { tuple, shared, protocols } = input;
  const entry = {
    schemaVersion: ENTRY_SCHEMA_VERSION,
    portal: tuple.portal,
    label: input.label,
    deployedAt: input.now,
    updatedAt: input.now,
    gitSha: input.gitSha,
    rollupVersion: tuple.rollupVersion,
    protocols,
    pool: tuple.pool,
    l2Token: tuple.l2Token,
    l2SipaBroadcaster: tuple.l2SipaBroadcaster,
    enclaveUrl: tuple.enclaveUrl,
    pcr0: tuple.pcr0,
    frozenNotesRefundVerifier: tuple.frozenNotesRefundVerifier,
    frozenDepositRefundVerifier: tuple.frozenDepositRefundVerifier,
    unprocessedDepositRefundVerifier: tuple.unprocessedDepositRefundVerifier,
    frozenNotesRefundVkSha256: input.frozenNotesRefundVkSha256,
    frozenDepositRefundVkSha256: input.frozenDepositRefundVkSha256,
    unprocessedDepositRefundVkSha256: input.unprocessedDepositRefundVkSha256,
    depositSubsidyManager: tuple.depositSubsidyManager,
    withdrawalSubsidyManager: tuple.withdrawalSubsidyManager,
    operationExecutor: tuple.operationExecutor!,
    fpcFunder: tuple.fpcFunder!,
    fpcBeneficiary: tuple.fpcBeneficiary!,
    fpcBeneficiarySalt: tuple.fpcBeneficiarySalt!,
    firstProverProofSubmitter: tuple.firstProverProofSubmitter,
    relayerAddress: tuple.relayerAddress,
    swapEscrowFactory: tuple.swapEscrowFactory,
    registrationController: input.registrationController,
    ...shared,
  };
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)) as unknown as Deployment;
}

export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? requireFlag('version');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const mode = parseManifestMode(process.argv);
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const envState = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const key = parseStringFlag(process.argv, 'key') ?? `${deploymentEnv}.json`;
  const v4Key = v4KeyFor(key);
  const now = new Date().toISOString();

  const bucket = parseStringFlag(process.argv, 'bucket') ?? (await state.deploymentEnvManifestBucket());
  const distributionId =
    parseStringFlag(process.argv, 'cloudfront-distribution-id') ?? (await state.deploymentEnvManifestCloudfrontId());
  const clients = defaultClients();
  const publishV4 = (mutate: (doc: DeploymentEnvManifestV4) => DeploymentEnvManifestV4) =>
    publishDeploymentEnvManifestV4({ bucket, distributionId, key: v4Key, label: version, plan, clients, mutate });

  const readPublishedV3 = async (): Promise<DeploymentEnvManifest> => {
    const v3 = await readObjectJson<DeploymentEnvManifest>(clients.s3, bucket, key);
    if (!v3 || v3.schemaVersion !== '3' || !v3.shared) {
      throw new Error(`s3://${bucket}/${key} is not a published schema-3 manifest; nothing to backfill from.`);
    }
    return v3;
  };

  if (mode.mode === 'backfill') {
    const v3 = await readPublishedV3();
    await publishV4(doc => backfillDeployments(doc, v3, mode.labels, { now }));
  } else if (mode.mode === 'patch-endpoints') {
    const [resolverBase, accountUrl] = await Promise.all([
      envState.getResolverServiceUrl(),
      envState.accountServiceUrl(),
    ]);
    const resolverGatewayUrl = resolverBase ? ccipGatewayUrl(resolverBase) : '';
    await publishV4(doc => patchEndpoints(doc, { resolverGatewayUrl, accountServiceUrl: accountUrl ?? '' }, now));
  } else if (mode.mode === 'remove') {
    const { portal } = mode;
    await publishV4(doc => removeDeployment(doc, portal));
  } else {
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
    const shared = await readSharedConfig(envState);
    const protocols: Protocols = { relayer: RELAYER_PROTOCOL, resolver: RESOLVER_PROTOCOL };
    const registrationController = await envState.getRegistrationController();
    const deployment = composeDeployment({
      tuple,
      shared,
      protocols,
      registrationController,
      deploymentEnv,
      label: version,
      gitSha,
      frozenNotesRefundVkSha256,
      frozenDepositRefundVkSha256,
      unprocessedDepositRefundVkSha256,
      now,
    });
    validateDeployment(deployment);
    console.log(`v4 entry for '${version}':\n${JSON.stringify(deployment, null, 2)}`);
    const v4Now = (await readObjectJson<DeploymentEnvManifestV4>(clients.s3, bucket, v4Key)) ?? emptyManifestV4();
    validateManifestV4(upsertDeployment(v4Now, deployment, now));

    if (plan) {
      if (mode.legacy) {
        console.log(`--plan: would publish versions.${version}.current to s3://${bucket}/${key} (v3, --legacy).`);
      }
      await publishV4(doc => upsertDeployment(doc, deployment, now));
      return;
    }
    if (mode.legacy) {
      const entry: DeploymentEntry = {
        version,
        gitSha,
        timestamp: now,
        ...tuple,
        frozenNotesRefundVkSha256,
        frozenDepositRefundVkSha256,
        unprocessedDepositRefundVkSha256,
      };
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
      console.log(`\nPublished versions.${version}.current to s3://${bucket}/${key} (--legacy).`);
    }
    await publishV4(doc => upsertDeployment(doc, deployment, now));
  }

  if (!plan && !parseStringFlag(process.argv, 'bucket') && !parseStringFlag(process.argv, 'key')) {
    const v4Url = manifestV4UrlFrom(await envState.deploymentEnvManifestUrl());
    await envState.recordDeploymentEnvManifestV4Url(v4Url);
    console.log(`\nPublished s3://${bucket}/${v4Key} (${v4Url}).`);
  }
}

function requireFlag(name: string): string {
  const v = parseStringFlag(process.argv, name);
  if (!v) {
    throw new Error(`Missing required --${name} flag`);
  }
  return v;
}

runAsScript(import.meta.url, run);
