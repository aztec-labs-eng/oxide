import { EthAddress } from '@aztec/aztec.js/addresses';
import { getPublicClient } from '@aztec/ethereum/client';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { l1PriorityFeeGweiOverride } from '@oxide/deploy-lib/l1_fees.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { fleetClients, fleetExists, fleetNames } from '../../fleet/fleet_infra.js';
import { applyVersionInfra, fleetRecord, resolveVersionInfraTarget } from '../../fleet/version_infra.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * 03-enclave-fleet: build the version's artifacts locally, then stand up its (empty) fleet.
 *
 * The TS owns the version state; `deploy/fleet-stage.sh` is the genuinely-shell half (docker builds,
 * nitro-cli EIF assembly + local PCR0 measurement, ECR/S3 pushes) and the Terraform root
 * `infra/version` is the AWS resource graph, applied through `version_infra.ts`. The fleet is created
 * at capacity 0 — 04-register approves the locally-measured PCR0 and only then raises the minimum, so
 * no enclave ever boots before its image is allow-listed.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const STAGE_SCRIPT = path.join(REPO_ROOT, 'deploy', 'fleet-stage.sh');

interface StageResult {
  pcr0: string;
  eifSha256: string;
  eifS3Key: string;
  bundleS3Key: string;
  tag: string;
  proxyImage: string;
  routerImage: string;
  registrarImage: string;
}

export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const l1PriorityFeeGwei = l1PriorityFeeGweiOverride();
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);
  const profile = profileFor(deploymentEnv);

  const recorded = await state.getFleet();
  if (!force && recorded) {
    console.log(`Fleet for '${version}' already staged: ${await state.getEnclaveUrl()}`);
    console.log('Re-stage with --force.');
    return;
  }

  const [portal, l2Token, aztecDeployment, chainId, proxyUri, routerUri, registrarUri, eifBucket] = await Promise.all([
    state.getPortal(),
    state.getL2Token(),
    state.getAztecDeployment(),
    state.chainId(),
    state.ecrProxyUri(),
    state.ecrRouterUri(),
    state.ecrRegistrarUri(),
    state.fleetEifBucket(),
  ]);
  if (!portal || !l2Token || !aztecDeployment) {
    throw new Error(`03-enclave-fleet: missing portal/l2-token/aztec-deployment for '${version}' — run 01-l1 + 02-l2.`);
  }

  // ── Shell half: build + measure + push ──────────────────────────────────────
  const stageEnv: NodeJS.ProcessEnv = {
    ...process.env,
    VERSION: version,
    DEPLOYMENT_ENV_NAME: deploymentEnv,
    PORTAL_ADDRESS: portal,
    L2_TOKEN_ADDRESS: l2Token,
    L1_CHAIN_ID: chainId,
    ROLLUP_VERSION: aztecDeployment.rollupVersion,
    PROXY_URI: proxyUri,
    ROUTER_URI: routerUri,
    REGISTRAR_URI: registrarUri,
    EIF_BUCKET: eifBucket,
    ENCLAVE_ARTIFACT: process.env.OXIDE_FLEET_ENCLAVE_ARTIFACT,
    PROXY_IMAGE: process.env.OXIDE_FLEET_PROXY_IMAGE,
    ROUTER_IMAGE: process.env.OXIDE_FLEET_ROUTER_IMAGE,
    REGISTRAR_IMAGE: process.env.OXIDE_FLEET_REGISTRAR_IMAGE,
  };
  const result = spawnSync('bash', [STAGE_SCRIPT], { env: stageEnv, stdio: ['inherit', 'pipe', 'inherit'] });
  if (result.status !== 0) {
    throw new Error(`fleet-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  const staged = parseStageOutput(result.stdout.toString());
  console.log(`Artifacts staged: pcr0=${staged.pcr0} tag=${staged.tag}`);

  const rpcUrl = process.env.ETHEREUM_HOST || (await state.l1RpcUrl());
  const l1Client = getPublicClient({ l1RpcUrls: [rpcUrl], l1ChainId: Number(chainId) });
  const portalContract = new OxidePortalContract(l1Client, portal as Hex);
  const actualChainId = String(await l1Client.getChainId());
  if (actualChainId !== chainId) {
    throw new Error(`L1 client is on chain ${actualChainId}, but ${deploymentEnv} expects ${chainId}.`);
  }
  if (!(await portalContract.isPcr0Approved(hashPcr0(Buffer.from(staged.pcr0, 'hex'))))) {
    if (stageEnv.ENCLAVE_ARTIFACT) {
      throw new Error('The supplied enclave artifact PCR0 is not approved on the recorded portal.');
    }
    const owner = await portalContract.getOwner();
    const deployer = privateKeyToAccount((process.env.L1_PRIVATE_KEY || (await state.deployerKey())) as Hex);
    if (!owner.equals(EthAddress.fromString(deployer.address))) {
      throw new Error(
        `PCR0 ${staged.pcr0} is not approved on portal ${portal}, and the deployer is not the portal owner. Deploy a new version.`,
      );
    }
  }

  // ── AWS half: the per-version Terraform root ─────────────────────────────────
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
  const target = await resolveVersionInfraTarget(deploymentEnv, version, region);
  // A fleet that exists under the version's names but outside the state was created by the SDK path,
  // whether or not its record was written; it is adopted, never rebuilt beside.
  const liveElsewhere =
    recorded !== undefined || (await fleetExists(fleetClients(region), fleetNames(deploymentEnv, version)));
  const outputs = applyVersionInfra(
    target,
    {
      deploymentEnv,
      accountId: target.accountId,
      version,
      instanceType: process.env.OXIDE_FLEET_INSTANCE_TYPE ?? profile.teeFleet.instanceType,
      maxSize: profile.teeFleet.maxSize,
      routerCount: profile.teeFleet.routerCount,
      drainGraceSeconds: profile.teeFleet.drainGraceSeconds,
      deregisterSettleSeconds: profile.teeFleet.deregisterSettleSeconds,
      feeJuiceLowThreshold: profile.teeFleet.feeJuiceLowThreshold,
      httpsRequired: profile.teeFleet.httpsRequired,
      eifS3Key: staged.eifS3Key,
      eifSha256: staged.eifSha256,
      bundleS3Key: staged.bundleS3Key,
      proxyImage: staged.proxyImage,
      routerImage: staged.routerImage,
      registrarImage: staged.registrarImage,
      l1PriorityFeeGwei,
    },
    { liveElsewhere, log: console.log },
  );
  console.log(`ASG: ${outputs.fleet.asgName} (capacity 0 until 04-register approves the PCR0)`);
  console.log(
    'Alarms: discovery-stale / registrar-errors / alb-5xx / fee-juice-low (04-register adds tee-routable + below-floor)',
  );

  await state.setPcr0(staged.pcr0);
  await state.setEnclaveUrl(outputs.enclaveUrl);
  await state.setFleet(fleetRecord(outputs.fleet, staged.tag));
  console.log(`Fleet staged for '${version}'. Enclave URL: ${outputs.enclaveUrl}`);
}

function parseStageOutput(stdout: string): StageResult {
  const lines = stdout
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  let parsed: Partial<StageResult>;
  try {
    parsed = JSON.parse(last) as Partial<StageResult>;
  } catch {
    throw new Error(`fleet-stage.sh emitted no JSON result line (got: ${last?.slice(0, 200)})`);
  }
  for (const key of [
    'pcr0',
    'eifSha256',
    'eifS3Key',
    'bundleS3Key',
    'tag',
    'proxyImage',
    'routerImage',
    'registrarImage',
  ] as const) {
    if (!parsed[key]) {
      throw new Error(`fleet-stage.sh result missing '${key}'`);
    }
  }
  return parsed as StageResult;
}

runAsScript(import.meta.url, run);
