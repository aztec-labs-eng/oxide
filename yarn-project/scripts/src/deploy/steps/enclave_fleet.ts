import { EthAddress } from '@aztec/aztec.js/addresses';

import { hydrateProcessEnvFor, isAwsEnv, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/aws_env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ensureAlb,
  ensureAsg,
  ensureCloudMapService,
  ensureFleetAlarms,
  ensureLaunchTemplate,
  ensureLifecycleRule,
  ensureRegistrarLambda,
  ensureRouterService,
  fleetClients,
  fleetNames,
  hostUserData,
} from '../../fleet/fleet_infra.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * 03-enclave-fleet: build the version's artifacts locally, then stand up its (empty) fleet.
 *
 * The TS owns the version state and the AWS resource graph; `deploy/fleet-stage.sh` is the
 * genuinely-shell half (docker builds, nitro-cli EIF assembly + local PCR0 measurement, ECR/S3
 * pushes). The fleet is created at capacity 0 — 04-register approves the locally-measured PCR0 and
 * only then raises the minimum, so no enclave ever boots before its image is allow-listed.
 *
 * Idempotent on the `fleet` version param: re-running is a no-op unless --force (which rebuilds the
 * artifacts under a fresh tag and reconverges every resource).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const STAGE_SCRIPT = path.join(REPO_ROOT, 'deploy', 'fleet-stage.sh');
const ROUTER_PORT = 8080;
const INSTANCE_TYPE = process.env.OXIDE_FLEET_INSTANCE_TYPE ?? 'c5.xlarge';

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
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');

  if (!isAwsEnv(env)) {
    throw new Error(`03-enclave-fleet: requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const state = VersionState.forEnv(env, version);

  if (!force && (await state.getFleet())) {
    console.log(`Fleet for '${version}' already staged: ${await state.getEnclaveUrl()}`);
    console.log('Re-stage with --force.');
    return;
  }

  const [portal, l2Token, aztecDeployment, chainId, teeUri, proxyUri, routerUri, registrarUri, shared] =
    await Promise.all([
      state.getPortal(),
      state.getL2Token(),
      state.getAztecDeployment(),
      state.chainId(),
      state.ecrTeeUri(),
      state.ecrProxyUri(),
      state.ecrRouterUri(),
      state.ecrRegistrarUri(),
      state.fleetShared(),
    ]);
  if (!portal || !l2Token || !aztecDeployment) {
    throw new Error(`03-enclave-fleet: missing portal/l2-token/aztec-deployment for '${version}' — run 01-l1 + 02-l2.`);
  }

  // ── Shell half: build + measure + push ──────────────────────────────────────
  const stageEnv: NodeJS.ProcessEnv = {
    ...process.env,
    VERSION: version,
    ENV_NAME: env,
    PORTAL_ADDRESS: portal,
    L2_TOKEN_ADDRESS: l2Token,
    L1_CHAIN_ID: chainId,
    ROLLUP_VERSION: aztecDeployment.rollupVersion,
    TEE_URI: teeUri,
    PROXY_URI: proxyUri,
    ROUTER_URI: routerUri,
    REGISTRAR_URI: registrarUri,
    EIF_BUCKET: shared.eifBucket,
    FORCE: force ? 'true' : 'false',
  };
  const result = spawnSync('bash', [STAGE_SCRIPT], { env: stageEnv, stdio: ['inherit', 'pipe', 'inherit'] });
  if (result.status !== 0) {
    throw new Error(`fleet-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  const staged = parseStageOutput(result.stdout.toString());
  console.log(`Artifacts staged: pcr0=${staged.pcr0} tag=${staged.tag}`);

  await assertPcr0Registrable(env, version, state, staged.pcr0);

  // ── AWS half: converge the per-version resource graph ───────────────────────
  const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-1';
  const names = fleetNames(env, version);
  const clients = fleetClients(region);
  const profile = profileFor(env);

  const cloudMapServiceId = await ensureCloudMapService(clients, shared.namespaceId, names.cloudMapService);
  console.log(`Cloud Map service: ${names.cloudMapService} (${cloudMapServiceId})`);

  const hostProfileArn = await state.teeHostInstanceProfileArn();
  const launchTemplateId = await ensureLaunchTemplate(clients, names.asg, {
    amiId: shared.teeHostAmiId,
    instanceType: INSTANCE_TYPE,
    securityGroupId: shared.hostSecurityGroupId,
    instanceProfileArn: hostProfileArn,
    envName: env,
    version,
    userData: hostUserData({
      envName: env,
      version,
      region,
      eifBucket: shared.eifBucket,
      eifS3Key: staged.eifS3Key,
      eifSha256: staged.eifSha256,
      bundleS3Key: staged.bundleS3Key,
      proxyImage: staged.proxyImage,
      cloudMapServiceId,
      asgName: names.asg,
      drainGraceSeconds: profile.teeFleet.drainGraceSeconds,
      deregisterSettleSeconds: profile.teeFleet.deregisterSettleSeconds,
    }),
  });
  console.log(`Launch template: ${names.asg} (${launchTemplateId})`);

  const alb = await ensureAlb(clients, names.alb, {
    subnetIds: shared.subnetIds,
    albSecurityGroupId: shared.albSecurityGroupId,
    routerPort: ROUTER_PORT,
  });
  console.log(`ALB: http://${alb.albDns}`);

  await ensureRouterService(clients, shared, {
    envName: env,
    version,
    region,
    serviceName: names.routerService,
    image: staged.routerImage,
    desiredCount: profile.teeFleet.routerCount,
    targetGroupArn: alb.targetGroupArn,
    routerPort: ROUTER_PORT,
  });
  console.log(`Router service: ${names.routerService} (${profile.teeFleet.routerCount} task(s))`);

  const lambdaArn = await ensureRegistrarLambda(clients, {
    name: names.registrar,
    image: staged.registrarImage,
    roleArn: shared.registrarRoleArn,
    envName: env,
    version,
    cloudMapServiceId,
    subnetIds: shared.privateSubnetIds,
    securityGroupId: shared.registrarSecurityGroupId,
  });
  await ensureLifecycleRule(clients, {
    ruleName: names.eventRule,
    asgName: names.asg,
    lambdaArn,
    lambdaName: names.registrar,
  });
  console.log(`Registrar lambda: ${names.registrar}`);

  await ensureAsg(clients, {
    asgName: names.asg,
    launchTemplateId,
    subnetIds: shared.privateSubnetIds,
    maxSize: profile.teeFleet.maxSize,
    envName: env,
    version,
  });
  console.log(`ASG: ${names.asg} (capacity 0 until 04-register approves the PCR0)`);

  await ensureFleetAlarms(clients, {
    envName: env,
    version,
    registrarName: names.registrar,
    albArn: alb.albArn,
    topicArn: shared.alarmsTopicArn,
    feeJuiceLowThreshold: profile.teeFleet.feeJuiceLowThreshold,
  });
  console.log('Alarms: unroutable / stale-discovery / registrar-errors / alb-5xx / fee-juice-low');

  await state.setPcr0(staged.pcr0);
  await state.setEnclaveUrl(`http://${alb.albDns}/rpc`);
  await state.setFleet({
    asgName: names.asg,
    launchTemplateId,
    albArn: alb.albArn,
    albDns: alb.albDns,
    targetGroupArn: alb.targetGroupArn,
    cloudMapServiceId,
    routerServiceName: names.routerService,
    registrarLambdaName: names.registrar,
    eventRuleName: names.eventRule,
    eifS3Key: staged.eifS3Key,
    eifSha256: staged.eifSha256,
    tag: staged.tag,
  });
  console.log(`Fleet staged for '${version}'. Enclave URL: http://${alb.albDns}/rpc`);
}

/**
 * Refuse to point a live version at an enclave image its portal can never accept.
 *
 * A portal renounces ownership at 04-register, freezing its allow-listed PCR0 set for good, so an
 * enclave change needs a new version (new portal). Without this gate the step would happily rewrite
 * the launch template and the version's expected PCR0: running instances keep serving, but every
 * replacement boots the unapprovable image and churns — a fleet that looks healthy right up until a
 * host dies. Checked before anything is mutated; the rebuilt artifacts are immutable and harmless.
 */
async function assertPcr0Registrable(
  env: Parameters<typeof hydrateProcessEnvFor>[0],
  version: string,
  state: VersionState,
  pcr0: string,
): Promise<void> {
  if ((await state.getPcr0()) === pcr0) {
    return;
  }
  await hydrateProcessEnvFor(env, version);
  const { l1Client, portal } = await setupContext({ l1: true, portal: true });
  if (await portal.isPcr0Approved(hashPcr0(Buffer.from(pcr0.replace(/^0x/, ''), 'hex')))) {
    return;
  }
  const owner = await portal.getOwner();
  if (owner.equals(EthAddress.fromString(l1Client.account.address))) {
    return;
  }
  throw new Error(
    `enclave image changed (pcr0 ${pcr0}) but portal ${process.env.PORTAL_ADDRESS} has renounced ownership ` +
      `(owner=${owner}), so this PCR0 can never be allow-listed. Deploy a new version instead:\n` +
      `  deploy/deploy seed --env ${env} --version <next> …  &&  deploy/deploy --env ${env} --version <next>\n` +
      `Nothing was changed; '${version}' still runs its registered image.`,
  );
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
