import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { ProtocolVersionState } from '@oxide/deploy-lib/state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, formatEther, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';
import { requireOutput, runTerraform } from '../terraform.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');
const IMAGE_SCRIPT = path.join(DEPLOY_DIR, 'build', 'relayer-image.sh');
const INSTALL_SCRIPT = path.join(DEPLOY_DIR, 'install', 'relayer-host.sh');

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const resolverState = ResolverState.forEnv(env);
  const versionState = ProtocolVersionState.forEnv(env, version);

  const [
    depositSubsidyManager,
    withdrawalSubsidyManager,
    operationExecutor,
    relayerKey,
    aztecNodeUrl,
    portal,
    deploymentStartCheckpoint,
  ] = await Promise.all([
    versionState.getDepositSubsidyManager(),
    versionState.getWithdrawalSubsidyManager(),
    versionState.getOperationExecutor(),
    versionState.relayerKey(),
    versionState.aztecNodeUrl(),
    versionState.getPortal(),
    versionState.getDeploymentStartCheckpoint(),
  ]);
  if (!depositSubsidyManager || !withdrawalSubsidyManager || !operationExecutor) {
    throw new Error(`missing L1 tuple contracts for '${version}' — run the portal-contracts step first.`);
  }
  if (!portal) {
    throw new Error(`no portal address for '${version}' — run the portal-contracts step first.`);
  }
  // Bind the relayer's SQLite path to the deployment's portal. An ordinary restage then reuses the existing DB —
  // preserving in-flight L1 txs, retry counts, and tombstones, none of which are rederivable from chain — while a
  // genuine binding change (redeployed contracts => new portal) resolves to a fresh path instead of opening
  // against mismatched contracts and crash-looping. Staging never deletes the store. An explicit
  // OXIDE_RELAYER_STATE_PATH in the environment wins.
  const scopedStatePath = `/var/lib/oxide-relayer/oxide-relayer-${portal.toLowerCase()}.sqlite3`;
  const relayerAddress = privateKeyToAccount(relayerKey as `0x${string}`).address;

  // prettier-ignore
  const tfVars = { 'env_name': env, 'version_name': version };

  if (plan) {
    runTerraform({ root: 'relayer', env, version, action: 'plan', vars: tfVars });
    console.log(
      `--plan: would converge oxide-relayer-${env}-${version}-host (above) and (re)start oxide-relayer ` +
        `for '${version}' (depositSubsidyManager=${depositSubsidyManager}, ` +
        `withdrawalSubsidyManager=${withdrawalSubsidyManager}, operationExecutor=${operationExecutor}, ` +
        `signer=${relayerAddress}). No service changes.`,
    );
    return;
  }

  const instanceId = requireOutput<string>(
    runTerraform({ root: 'relayer', env, version, vars: tfVars }),
    'relayer_instance_id',
    'relayer',
  );

  const [chainId, l1RpcUrl, envManifestUrl, relayerUri, proverNodeUrl, otelEndpoint] = await Promise.all([
    resolverState.chainId(),
    resolverState.l1RpcUrl(),
    resolverState.envManifestUrl(),
    resolverState.ecrRelayerUri(),
    resolverState.proverNodeUrl(),
    resolverState.getOtelCollectorEndpoint(),
  ]);

  // Surface the signer's balance up front: it is funded by hand (the address is published in the env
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
      `withdrawalSubsidyManager=${withdrawalSubsidyManager} operationExecutor=${operationExecutor} ` +
      `node=${aztecNodeUrl} manifest=${envManifestUrl}`,
  );
  const relayerImage = buildRelayerImage({ env, version, relayerUri, force });

  const shellEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ENV_NAME: env,
    VERSION: version,
    RELAYER_IMAGE: relayerImage,
    INSTANCE_ID: instanceId,
    OXIDE_ENV_MANIFEST_URL: envManifestUrl,
    L1_RPC_URL: l1RpcUrl,
    AZTEC_NODE_URL: aztecNodeUrl,
    L1_PRIVATE_KEY: relayerKey,
    OXIDE_RELAYER_MODES: process.env.OXIDE_RELAYER_MODES ?? 'deposits,withdrawals,l1-operations,fpc-funding',
    OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER: depositSubsidyManager,
    OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER: withdrawalSubsidyManager,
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
  const result = spawnSync('bash', [INSTALL_SCRIPT], { stdio: 'inherit', env: shellEnv });
  if (result.status !== 0) {
    throw new Error(`install/relayer-host.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  console.error(`Relayer running for '${version}' (signer ${relayerAddress}).`);
}

export function preconditions(opts: StepOpts): Precondition[] {
  const versionState = ProtocolVersionState.forEnv(opts.env, opts.version!);
  const resolverState = ResolverState.forEnv(opts.env);
  return [
    {
      name: 'l1-tuple-recorded',
      producedBy: 'protocol:portal-contracts',
      check: async () => {
        const [portal, deposit, withdrawal, executor] = await Promise.all([
          versionState.getPortal(),
          versionState.getDepositSubsidyManager(),
          versionState.getWithdrawalSubsidyManager(),
          versionState.getOperationExecutor(),
        ]);
        const missing = [
          portal ? '' : 'portal',
          deposit ? '' : 'deposit-subsidy-manager',
          withdrawal ? '' : 'withdrawal-subsidy-manager',
          executor ? '' : 'operation-executor',
        ].filter(Boolean);
        return missing.length === 0
          ? undefined
          : `missing ${missing.join(', ')} — run the portal-contracts step first.`;
      },
    },
    {
      name: 'signer-seeded',
      check: async () => {
        const address = await versionState.getRelayerAddress();
        return address ? undefined : `no relayer signer for '${opts.version}' — run 'oxide relayer seed' first.`;
      },
    },
    {
      name: 'signer-funded',
      severity: 'advisory',
      check: async () => {
        const address = await versionState.getRelayerAddress();
        if (!address) {
          return undefined;
        }
        return (await isUnfunded(await resolverState.l1RpcUrl(), address))
          ? `signer ${address} is unfunded — the relayer will start and idle until it is funded.`
          : undefined;
      },
    },
  ];
}

function buildRelayerImage(opts: { env: string; version: string; relayerUri: string; force: boolean }): string {
  const result = spawnSync('bash', [IMAGE_SCRIPT], {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: {
      ...process.env,
      ENV_NAME: opts.env,
      VERSION: opts.version,
      RELAYER_SERVICE_URI: opts.relayerUri,
      FORCE: opts.force ? 'true' : 'false',
    },
  });
  if (result.status !== 0) {
    throw new Error(`build/relayer-image.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  const last = result.stdout
    .toString()
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .pop();
  let parsed: { relayerImage?: string };
  try {
    parsed = JSON.parse(last ?? '') as { relayerImage?: string };
  } catch {
    throw new Error(`build/relayer-image.sh emitted no JSON result line (got: ${last?.slice(0, 200)})`);
  }
  if (!parsed.relayerImage) {
    throw new Error('build/relayer-image.sh result missing relayerImage.');
  }
  return parsed.relayerImage;
}

runAsScript(import.meta.url, run);
