import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, formatEther, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

/**
 * Launch (or re-stage) this version's relayer host. Each version owns one small egress-only EC2
 * instance (`oxide-relayer-<deployment-env>-<version>-host`) running oxide-relayer against the version's
 * deployment-env-manifest entry, Aztec node, and subsidy managers (the DepositSubsidyManager and the
 * ProverSubsidyManager), signing with the version-scoped relayer key — so relayers for
 * two versions run side by side during a migration. The version teardown terminates the host; its
 * SQLite state dies with it.
 *
 * The relayer key is seeded per version (`seed --relayer-key`) and funded by hand; its address is
 * published in the deployment env manifest entry (`relayerAddress`) so operators can look it up. This step
 * surfaces the current balance and warns when it is zero — the relayer starts either way and idles
 * until funded.
 *
 *   --deployment-env dev --version v4 [--force] [--plan]
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const deploymentEnvState = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const versionState = VersionState.forDeploymentEnv(deploymentEnv, version);

  const [
    depositSubsidyManager,
    proverSubsidyManager,
    plainWithdrawalSubsidyManager,
    operationExecutor,
    relayerKey,
    aztecNodeUrl,
    portal,
    deploymentStartCheckpoint,
  ] = await Promise.all([
    versionState.getDepositSubsidyManager(),
    versionState.getProverSubsidyManager(),
    versionState.getPlainWithdrawalSubsidyManager(),
    versionState.getOperationExecutor(),
    versionState.relayerKey(),
    versionState.aztecNodeUrl(),
    versionState.getPortal(),
    versionState.getDeploymentStartCheckpoint(),
  ]);
  if (!depositSubsidyManager || !proverSubsidyManager || !plainWithdrawalSubsidyManager || !operationExecutor) {
    throw new Error(`missing L1 tuple contracts for '${version}' — run the 01-l1 step first.`);
  }
  if (!portal) {
    throw new Error(`no portal address for '${version}' — run the 01-l1 step first.`);
  }
  // Bind the relayer's SQLite path to the deployment's portal. An ordinary restage then reuses the existing DB —
  // preserving in-flight L1 txs, retry counts, and tombstones, none of which are rederivable from chain — while a
  // genuine binding change (redeployed contracts => new portal) resolves to a fresh path instead of opening
  // against mismatched contracts and crash-looping. Staging never deletes the store. An explicit
  // OXIDE_RELAYER_STATE_PATH in the environment wins.
  const scopedStatePath = `/var/lib/oxide-relayer/oxide-relayer-${portal.toLowerCase()}.sqlite3`;
  const relayerAddress = privateKeyToAccount(relayerKey as `0x${string}`).address;

  if (plan) {
    console.log(
      `--plan: would launch-or-reuse oxide-relayer-${deploymentEnv}-${version}-host and (re)start oxide-relayer ` +
        `for '${version}' (depositSubsidyManager=${depositSubsidyManager}, ` +
        `proverSubsidyManager=${proverSubsidyManager}, operationExecutor=${operationExecutor}, ` +
        `plainWithdrawalSubsidyManager=${plainWithdrawalSubsidyManager}, ` +
        `signer=${relayerAddress}). No service changes.`,
    );
    return;
  }

  const [chainId, l1RpcUrl, deploymentEnvManifestUrl, relayerUri, launchTemplateId, proverNodeUrl, otelEndpoint] =
    await Promise.all([
      deploymentEnvState.chainId(),
      deploymentEnvState.l1RpcUrl(),
      deploymentEnvState.deploymentEnvManifestUrl(),
      deploymentEnvState.ecrRelayerUri(),
      deploymentEnvState.relayerHostLaunchTemplateId(),
      deploymentEnvState.proverNodeUrl(),
      deploymentEnvState.getOtelCollectorEndpoint(),
    ]);

  // Surface the signer's balance up front: it is funded by hand (the address is published in the deployment env
  // manifest), and an unfunded relayer starts but cannot submit.
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl) });
  const balance = await publicClient.getBalance({ address: relayerAddress });
  console.error(`Relayer signer ${relayerAddress} balance: ${formatEther(balance)} ETH`);
  if (balance === 0n) {
    console.error(`WARNING: relayer signer is unfunded — fund ${relayerAddress} or the relayer cannot submit.`);
  }

  console.error(
    `Staging relayer host for '${version}': depositSubsidyManager=${depositSubsidyManager} ` +
      `proverSubsidyManager=${proverSubsidyManager} operationExecutor=${operationExecutor} ` +
      `plainWithdrawalSubsidyManager=${plainWithdrawalSubsidyManager} ` +
      `node=${aztecNodeUrl} manifest=${deploymentEnvManifestUrl}`,
  );
  const shellEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DEPLOYMENT_ENV_NAME: deploymentEnv,
    VERSION: version,
    FORCE: force ? 'true' : 'false',
    RELAYER_SERVICE_URI: relayerUri,
    LAUNCH_TEMPLATE_ID: launchTemplateId,
    OXIDE_DEPLOYMENT_ENV_MANIFEST_URL: deploymentEnvManifestUrl,
    READ_L1_RPC_URL: l1RpcUrl,
    AZTEC_NODE_URL: aztecNodeUrl,
    L1_PRIVATE_KEY: relayerKey,
    OXIDE_RELAYER_MODES: process.env.OXIDE_RELAYER_MODES ?? 'deposits,withdrawals,l1-operations,fpc-funding',
    OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER: depositSubsidyManager,
    OXIDE_RELAYER_PROVER_SUBSIDY_MANAGER: proverSubsidyManager,
    OXIDE_RELAYER_PLAIN_WITHDRAWAL_SUBSIDY_MANAGER: plainWithdrawalSubsidyManager,
    OXIDE_RELAYER_OPERATION_EXECUTOR: operationExecutor,
    OXIDE_RELAYER_ALLOW_UNPROFITABLE: process.env.OXIDE_RELAYER_ALLOW_UNPROFITABLE ?? 'true',
  };
  if (proverNodeUrl) {
    shellEnv.OXIDE_RELAYER_PROVER_NODE_URL = proverNodeUrl;
  }
  // Metrics flow through the env's private OTel collector. Without the endpoint the relayer runs with
  // telemetry as a no-op, so a pre-collector env still deploys.
  if (otelEndpoint) {
    shellEnv.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = otelEndpoint;
  } else {
    console.error(`WARNING: no shared otel/collector-endpoint param — the relayer will export no metrics.`);
  }
  if (!shellEnv.OXIDE_RELAYER_STATE_PATH) {
    shellEnv.OXIDE_RELAYER_STATE_PATH = scopedStatePath;
  }
  // Fresh-DB withdrawal discovery starts at the portal's deploy-time checkpoint. Ignored once the store has a
  // cursor, so it only matters on a first deploy or a state-loss rescan. An explicit env value wins.
  if (!shellEnv.OXIDE_RELAYER_WITHDRAWAL_START_CHECKPOINT && deploymentStartCheckpoint !== undefined) {
    shellEnv.OXIDE_RELAYER_WITHDRAWAL_START_CHECKPOINT = String(deploymentStartCheckpoint);
  }
  const result = spawnSync('bash', [path.join(DEPLOY_DIR, 'relayer-stage.sh')], { stdio: 'inherit', env: shellEnv });
  if (result.status !== 0) {
    throw new Error(`relayer-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  console.error(`Relayer running for '${version}' (signer ${relayerAddress}).`);
}

runAsScript(import.meta.url, run);
