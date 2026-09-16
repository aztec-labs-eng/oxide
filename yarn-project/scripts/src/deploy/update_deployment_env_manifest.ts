import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState, ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';
import { type FpcBeneficiaryBurn, type VersionDeployment, VersionState } from '@oxide/deploy-lib/state.js';
import { readControllerAccountFactory } from '@oxide/l1-contracts';

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Address, createPublicClient, http } from 'viem';

import {
  type Deployment,
  type DeploymentEnvManifest,
  type SharedConfig,
  ZERO_ADDRESS,
  defaultClients,
  patchEndpoints,
  publishDeploymentEnvManifest,
  readSharedConfig,
  removeDeployment,
  upsertDeployment,
  validateDeployment,
} from '../lib/deployment_env_manifest.js';
import { runAsScript } from '../lib/entrypoint.js';
import { type StepOpts, rejectUnknownFlags } from './cli_args.js';
import { assertFunderAllowlisted } from './fpc_funder_allowlist.js';
import { chainGuard } from './guards.js';

/**
 * The per-version deploy's deployment-env-manifest step. Publishes one version's deployment to
 * `<deployment-env>.v4.json` (one self-contained entry per portal, upsert by portal). The maintenance modes edit the
 * document without a deploy; `--plan` reads, mutates a copy, validates and prints the diff without writing.
 *
 *   --deployment-env dev --version v4 [--plan] [--git-sha <40-hex>] [--bucket <name>] [--cloudfront-distribution-id <id>]
 *     [--frozen-notes-refund-vk-sha256 <64-hex>] [--frozen-deposit-refund-vk-sha256 <64-hex>]
 *     [--unprocessed-deposit-refund-vk-sha256 <64-hex>]
 *   --deployment-env dev --version v4 --patch-endpoints              rewrite both endpoint URLs on every entry from SSM
 *   --deployment-env dev --version v4 --remove <portal>              retire an entry
 *
 * The maintenance modes read `--version` only because the orchestrator requires it. An entry takes its env handles
 * from SSM (`readSharedConfig`) at publish time.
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

export type ManifestMode = { mode: 'publish' } | { mode: 'patch-endpoints' } | { mode: 'remove'; portal: string };

export function parseManifestMode(argv: readonly string[]): ManifestMode {
  const modes: ManifestMode[] = [];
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
    throw new Error(`use one of --patch-endpoints, --remove (got ${modes.map(m => m.mode).join(', ')}).`);
  }
  return modes[0] ?? { mode: 'publish' };
}

const REQUIRED_TUPLE_FIELDS: readonly [keyof VersionDeployment, string][] = [
  ['operationExecutor', 'operation-executor'],
  ['fpcFunder', 'fpc-funder'],
  ['fpcBeneficiary', 'fpc-beneficiary'],
  ['fpcBeneficiarySalt', 'fpc-beneficiary-salt'],
  ['depositSubsidyManager', 'deposit-subsidy-manager'],
  ['withdrawalSubsidyManager', 'withdrawal-subsidy-manager'],
];

export function composeDeployment(input: {
  tuple: VersionDeployment;
  shared: SharedConfig;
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
    if (!input.tuple[key] || input.tuple[key] === ZERO_ADDRESS) {
      throw new Error(
        `no ${key} for '${input.label}': /oxide/${input.deploymentEnv}/versions/${input.label}/${param} is unset; ` +
          'run the deploy step that writes it before 05-manifest.',
      );
    }
  }
  const { tuple, shared } = input;
  const entry = {
    portal: tuple.portal,
    label: input.label,
    deployedAt: input.now,
    updatedAt: input.now,
    gitSha: input.gitSha,
    rollupVersion: tuple.rollupVersion,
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
    depositSIPAImplementation: tuple.depositSIPAImplementation,
    registrationSIPAImplementation: tuple.registrationSIPAImplementation,
    relayerAddress: tuple.relayerAddress,
    swapEscrowFactory: tuple.swapEscrowFactory,
    registrationController: input.registrationController,
    ...shared,
  };
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)) as unknown as Deployment;
}

function burnOf(burns: readonly FpcBeneficiaryBurn[], tuple: VersionDeployment): FpcBeneficiaryBurn | undefined {
  return burns.find(
    b =>
      b.beneficiary?.toLowerCase() === tuple.fpcBeneficiary?.toLowerCase() &&
      b.portal?.toLowerCase() === tuple.portal.toLowerCase(),
  );
}

/**
 * Refuse to publish an account factory the version cannot serve. The ClaimFPC binds the factory at its one-shot
 * configure, so a beneficiary baked against another factory would sponsor accounts the published factory never
 * deploys; and the controller the registry names binds its factory immutably, so a recorded factory the controller
 * does not carry means the deployment-env record and the chain disagree.
 *
 * A burn that carries no factory is absent evidence, not agreement. The controller's own binding proves what the
 * controller deploys and proves nothing about what a counterfactual ClaimFPC bound at its configure, so the publish
 * refuses and `deploy:backfill-fpc-factory` supplies the evidence from the published entry of that burn's portal.
 */
export function assertPublishedFactoryBound(a: {
  version: string;
  published: string;
  burnFactory?: string;
  controllerFactory: string;
}): void {
  const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  if (a.burnFactory === undefined) {
    throw new Error(
      `05-manifest: the recorded FPC burn of '${a.version}' carries no accountFactory, so this publish cannot ` +
        `prove that its ClaimFPC binds the published factory ${a.published}. Run deploy:backfill-fpc-factory to ` +
        'record the factory of each burn from the published entry of its portal, review the plan, then apply it.',
    );
  }
  if (!same(a.burnFactory, a.published)) {
    throw new Error(
      `05-manifest: the ClaimFPC of '${a.version}' was derived against accountFactory ${a.burnFactory}, but the ` +
        `deployment env now records ${a.published}. That FPC's configure is one-shot, so it cannot follow the ` +
        'factory. Seed a new salt and re-run 01-l1 --force for this version.',
    );
  }
  if (!same(a.controllerFactory, a.published)) {
    throw new Error(
      `05-manifest: the RegistrationController the NameRegistry names binds accountFactory ${a.controllerFactory}, ` +
        `but the deployment env records ${a.published}. Re-run the deployment-env contracts step so the record ` +
        'and the chain agree before you publish.',
    );
  }
}

export async function run(opts?: StepOpts): Promise<void> {
  rejectUnknownFlags(process.argv);
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? requireFlag('version');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const mode = parseManifestMode(process.argv);
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const envState = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const key = parseStringFlag(process.argv, 'key') ?? `${deploymentEnv}.v4.json`;
  const now = new Date().toISOString();

  const bucket = parseStringFlag(process.argv, 'bucket') ?? (await state.deploymentEnvManifestBucket());
  const distributionId =
    parseStringFlag(process.argv, 'cloudfront-distribution-id') ?? (await state.deploymentEnvManifestCloudfrontId());
  const kmsKeyArn = await envState.kmsKeyArn();
  const clients = defaultClients();
  const publish = (mutate: (doc: DeploymentEnvManifest) => DeploymentEnvManifest) =>
    publishDeploymentEnvManifest({ bucket, distributionId, kmsKeyArn, key, label: version, plan, clients, mutate });

  if (mode.mode === 'patch-endpoints') {
    const [resolverBase, accountUrl] = await Promise.all([
      envState.getResolverServiceUrl(),
      envState.accountServiceUrl(),
    ]);
    const resolverGatewayUrl = resolverBase ? ccipGatewayUrl(resolverBase) : '';
    await publish(doc => patchEndpoints(doc, { resolverGatewayUrl, accountServiceUrl: accountUrl ?? '' }, now));
    return;
  }
  if (mode.mode === 'remove') {
    const { portal } = mode;
    await publish(doc => removeDeployment(doc, portal));
    return;
  }

  const gitSha = parseStringFlag(process.argv, 'git-sha') ?? gitHead();
  const frozenNotesRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-notes-refund-vk-sha256') ?? vkSha256('frozen_notes_refund');
  const frozenDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'frozen-deposit-refund-vk-sha256') ?? vkSha256('frozen_deposit_refund');
  const unprocessedDepositRefundVkSha256 =
    parseStringFlag(process.argv, 'unprocessed-deposit-refund-vk-sha256') ?? vkSha256('unprocessed_deposit_refund');

  const tuple = await state.readDeployment({ requireRelayer: profileFor(deploymentEnv).requiresRelayer });
  const shared = await readSharedConfig(envState);
  const [l1RpcUrl, nameRegistry, burns] = await Promise.all([
    state.l1RpcUrl(),
    state.nameRegistry(),
    state.getFpcBeneficiaryBurns(),
  ]);
  await chainGuard(state, l1RpcUrl);
  const publicClient = createPublicClient({ transport: http(l1RpcUrl) });
  const { controller } = await assertFunderAllowlisted(publicClient, {
    nameRegistry: nameRegistry as Address,
    fpcFunder: requireFunder(tuple, deploymentEnv, version),
    version,
  });
  assertPublishedFactoryBound({
    version,
    published: shared.accountFactory,
    burnFactory: burnOf(burns, tuple)?.accountFactory,
    controllerFactory: await readControllerAccountFactory(publicClient, controller),
  });
  const deployment = composeDeployment({
    tuple,
    shared,
    registrationController: controller,
    deploymentEnv,
    label: version,
    gitSha,
    frozenNotesRefundVkSha256,
    frozenDepositRefundVkSha256,
    unprocessedDepositRefundVkSha256,
    now,
  });
  validateDeployment(deployment);
  console.log(`entry for '${version}':\n${JSON.stringify(deployment, null, 2)}`);
  await publish(doc => upsertDeployment(doc, deployment, now));
  if (!plan) {
    console.log(`\nPublished s3://${bucket}/${key} (${await envState.deploymentEnvManifestUrl()}).`);
  }
}

function requireFunder(tuple: VersionDeployment, deploymentEnv: string, label: string): Address {
  if (!tuple.fpcFunder || tuple.fpcFunder === ZERO_ADDRESS) {
    throw new Error(
      `no fpcFunder for '${label}': /oxide/${deploymentEnv}/versions/${label}/fpc-funder is unset; run 01-l1 before 05-manifest.`,
    );
  }
  return tuple.fpcFunder as Address;
}

function requireFlag(name: string): string {
  const v = parseStringFlag(process.argv, name);
  if (!v) {
    throw new Error(`Missing required --${name} flag`);
  }
  return v;
}

runAsScript(import.meta.url, run);
