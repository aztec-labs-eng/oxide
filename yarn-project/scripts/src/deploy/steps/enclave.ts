import { EC2Client } from '@aws-sdk/client-ec2';
import { SSMClient } from '@aws-sdk/client-ssm';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { cliCredentialProvider } from '../../lib/credentials.js';
import { findRunningHost, launchHost, publicIpOf } from '../../lib/ec2_hosts.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { isSsmOnline, readSentinel, runHostScript } from '../../lib/ssm_run.js';
import { type EnclaveBuildProvenance, VersionState } from '../../lib/state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * The per-version enclave step. Builds the oxide-tee + proxy images with this version's portal context
 * baked in, pushes them to ECR, launches-or-reuses the version's Nitro host, builds the EIF on that host
 * over SSM, gates on the proxy's external /health, and records pcr0, enclave-url, and the inputs PCR0
 * came from in version SSM.
 *
 * The work spans two machines because neither can do both halves: only this one has the source, and only
 * the host has nitro-cli and the contiguous memory `build-enclave` needs. ECR carries the images across.
 * The host's half is `enclave/aws/host_stage.sh`, shipped and run over SSM.
 *
 * Idempotent on `enclave-url`: re-running is a no-op unless --force, which rebuilds the images under a
 * fresh tag and re-stages the existing host.
 */

const DEFAULT_REGION = 'us-east-1';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const ENCLAVE_DIR = path.join(REPO_ROOT, 'enclave');
const ENCLAVE_IMAGE = 'oxide-tee-enclave:latest';
const PROXY_IMAGE = 'oxide-tee-proxy:latest';
const UNITS = ['oxide-tee-enclave.service', 'oxide-tee-vsock-bridge.service', 'oxide-tee-proxy.service'];
const HOST_DEPLOY_SENTINEL = '::oxide-host-deploy::';
const RETRY_DELAYS_MS = [5_000, 15_000, 45_000];

/** Baked into the images as build args, and therefore committed to by PCR0. */
export interface PortalContext {
  portalAddress: string;
  l2TokenAddress: string;
  l1ChainId: string;
  rollupVersion: string;
}

/** What `host_stage.sh` reports once the EIF is built and the services are up. */
export interface HostDeploy {
  pcr0: string;
  eifSha256: string;
  /** The host's nitro-cli, reported on every stage — the EIF is rebuilt even when the images are not. */
  nitroCliVersion: string;
}

/** Everything that determined the image, which is one of PCR0's two inputs. */
export type ImageProvenance = Omit<EnclaveBuildProvenance, 'nitroCliVersion'>;

interface StagedImages {
  tag: string;
  enclaveImageUri: string;
  proxyImageUri: string;
  /** Null when both images were reused: the prior deploy already recorded these same inputs. */
  provenance: ImageProvenance | null;
}

/**
 * Version + commit + a hash of the portal context. The context is baked into the image and committed by
 * PCR0, so the tag has to include it: redeploying the same version at the same commit against a
 * different portal (after `teardown --complete`) must rebuild rather than reuse a stale image. Same
 * inputs give the same tag, which is what makes an already-present tag safe to reuse.
 */
export function imageTag(version: string, gitSha: string, ctx: PortalContext): string {
  const context = `${ctx.portalAddress}/${ctx.l1ChainId}/${ctx.l2TokenAddress}/${ctx.rollupVersion}`;
  return `${version}-${gitSha}-${createHash('sha256').update(context).digest('hex').slice(0, 12)}`;
}

export function parseHostDeploy(stdout: string): HostDeploy {
  const payload = readSentinel(stdout, HOST_DEPLOY_SENTINEL);
  let parsed: Partial<HostDeploy>;
  try {
    parsed = JSON.parse(payload) as Partial<HostDeploy>;
  } catch {
    throw new Error(`host stage payload is not JSON: ${payload}`);
  }
  if (!parsed.pcr0 || !parsed.eifSha256 || !parsed.nitroCliVersion) {
    throw new Error(`host stage payload is missing pcr0, eifSha256 or nitroCliVersion: ${payload}`);
  }
  return { pcr0: parsed.pcr0, eifSha256: parsed.eifSha256, nitroCliVersion: parsed.nitroCliVersion };
}

/**
 * The two halves of a PCR0 explanation. A run that built reports the image half outright; a run that
 * reused images carries the stored record forward with the freshly-observed nitro-cli version, because
 * that half can drift between host launches while the image identity cannot. Undefined when there is no
 * image half from either source — a nitro-cli version on its own explains nothing.
 */
export function joinProvenance(
  built: ImageProvenance | null,
  nitroCliVersion: string,
  stored: EnclaveBuildProvenance | undefined,
): EnclaveBuildProvenance | undefined {
  const image = built ?? stored;
  if (!image || !nitroCliVersion) {
    return undefined;
  }
  const { nitroCliVersion: _prior, ...rest } = image as EnclaveBuildProvenance;
  return { ...rest, nitroCliVersion };
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');

  if (!isAwsEnv(env)) {
    throw new Error(`03-enclave: requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const state = VersionState.forEnv(env, version);

  if (!force && (await state.hasEnclave())) {
    console.log(`Enclave for '${version}' already staged: ${await state.getEnclaveUrl()}`);
    console.log('Re-stage with --force.');
    return;
  }

  const [portal, l2Token, aztecDeployment, chainId, teeUri, proxyUri, launchTemplateId] = await Promise.all([
    state.getPortal(),
    state.getL2Token(),
    state.getAztecDeployment(),
    state.chainId(),
    state.ecrTeeUri(),
    state.ecrProxyUri(),
    state.launchTemplateId(),
  ]);
  if (!portal) {
    throw new Error(`no portal for '${version}' — run the 01-l1 step first.`);
  }
  if (!l2Token) {
    throw new Error(`no l2-token for '${version}' — run the 02-l2 step first.`);
  }
  if (!aztecDeployment?.rollupVersion) {
    throw new Error(`aztec-deployment cache for '${version}' has no rollupVersion — re-run the 01-l1 step.`);
  }

  const ctx: PortalContext = {
    portalAddress: portal,
    l2TokenAddress: l2Token,
    l1ChainId: chainId,
    rollupVersion: aztecDeployment.rollupVersion,
  };
  const credentials = cliCredentialProvider();
  const ec2 = new EC2Client({ region: DEFAULT_REGION, credentials });
  const ssm = new SSMClient({ region: DEFAULT_REGION, credentials });

  const images = await ensureImages({ version, ctx, teeUri, proxyUri, force });

  const nameTag = `oxide-tee-${env}-${version}-host`;
  const instanceId = await ensureHost(ec2, ssm, { nameTag, launchTemplateId });
  const publicIp = await publicIpOf(ec2, instanceId);
  if (!publicIp) {
    throw new Error(`instance ${instanceId} has no public IP.`);
  }
  console.log(`  host ${instanceId} ip=${publicIp}`);

  console.log('Waiting for host provisioning (cloud-init + docker + nitro-cli)...');
  await waitProvisioned(ssm, instanceId);

  console.log('== Stage on the Nitro host via SSM ==');
  const host = await stageOnHost(ssm, instanceId, images, version);

  const proxyPort = process.env.PROXY_HTTP_PORT ?? process.env.TEE_PROXY_PORT ?? '8080';
  const enclaveUrl = `http://${publicIp}:${proxyPort}/rpc`;
  const healthUrl = `http://${publicIp}:${proxyPort}/health`;
  console.log(`== External /health (${healthUrl}) ==`);
  await waitFor(`${healthUrl} to return OK`, 60, 5_000, () => isHealthy(healthUrl));

  await state.setPcr0(host.pcr0);
  await state.setEnclaveUrl(enclaveUrl);
  const provenance = joinProvenance(images.provenance, host.nitroCliVersion, await state.getBuildProvenance());
  if (provenance) {
    await state.setBuildProvenance(provenance);
  }

  console.log(
    `\nEnclave staged for '${version}': pcr0=${host.pcr0} url=${enclaveUrl} ` +
      `eifSha256=${host.eifSha256} host=${instanceId}`,
  );
}

/**
 * Get both images into ECR under one content-derived tag, building only when a tag is absent. A prior run
 * can leave one image present and the other missing (they are pushed sequentially), so presence is
 * tracked per image; the build is deterministic, so rebuilding to recover the missing half reproduces the
 * present half too.
 */
async function ensureImages(o: {
  version: string;
  ctx: PortalContext;
  teeUri: string;
  proxyUri: string;
  force: boolean;
}): Promise<StagedImages> {
  const gitSha = execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  const teeRepo = repositoryOf(o.teeUri);
  const proxyRepo = repositoryOf(o.proxyUri);

  let tag = imageTag(o.version, gitSha, o.ctx);
  let haveEnclave = ecrDigest(teeRepo, tag) !== undefined;
  let haveProxy = ecrDigest(proxyRepo, tag) !== undefined;

  // --force with both already present pushes under a fresh tag rather than failing on ECR's immutable-tag
  // overwrite. A partial state isn't both-present, so it falls through to the per-image guards below.
  if (o.force && haveEnclave && haveProxy) {
    tag = `${tag}-${Math.floor(Date.now() / 1000)}`;
    haveEnclave = false;
    haveProxy = false;
    console.log(`Images for this commit already in ECR; --force rebuild under fresh tag ${tag}.`);
  }

  const images: StagedImages = {
    tag,
    enclaveImageUri: `${o.teeUri}:${tag}`,
    proxyImageUri: `${o.proxyUri}:${tag}`,
    provenance: null,
  };
  console.log(
    [
      `Portal context for '${o.version}' (baked into PCR0):`,
      `  portal     : ${o.ctx.portalAddress}`,
      `  l2 token   : ${o.ctx.l2TokenAddress}`,
      `  l1 chain   : ${o.ctx.l1ChainId}`,
      `  rollup ver : ${o.ctx.rollupVersion}`,
      `  image      : ${images.enclaveImageUri}`,
      `  proxy image: ${images.proxyImageUri}`,
    ].join('\n'),
  );

  if (haveEnclave && haveProxy) {
    console.log(`== Images for ${tag} already in ECR — reusing (immutable tags; skip build/push) ==`);
    return images;
  }

  console.log('== Build enclave image ==');
  runOrThrow('bash', [path.join(ENCLAVE_DIR, 'build.sh')], {
    ...process.env,
    PORTAL_ADDRESS: o.ctx.portalAddress,
    L2_TOKEN_ADDRESS: o.ctx.l2TokenAddress,
    L1_CHAIN_ID: o.ctx.l1ChainId,
    ROLLUP_VERSION: o.ctx.rollupVersion,
  });

  console.log('== Build proxy image ==');
  const proxyDockerfile = path.join(REPO_ROOT, 'yarn-project', 'tee-proxy', 'Dockerfile');
  runOrThrow('docker', ['build', '-f', proxyDockerfile, '-t', PROXY_IMAGE, REPO_ROOT]);

  console.log(`== Push images to ECR (${tag}) ==`);
  await withRetry('ecr login', () => ecrLogin(registryOf(o.teeUri)));
  for (const [present, local, remote] of [
    [haveEnclave, ENCLAVE_IMAGE, images.enclaveImageUri],
    [haveProxy, PROXY_IMAGE, images.proxyImageUri],
  ] as const) {
    if (present) {
      console.log(`  ${local} already in ECR under ${tag}; skipping push.`);
      continue;
    }
    runOrThrow('docker', ['tag', local, remote]);
    await withRetry(`docker push ${remote}`, () => runOrThrow('docker', ['push', remote]));
  }

  const enclaveImageDigest = ecrDigest(teeRepo, tag);
  const proxyImageDigest = ecrDigest(proxyRepo, tag);
  if (!enclaveImageDigest || !proxyImageDigest) {
    throw new Error(`pushed both images under ${tag} but ECR reports no manifest digest for them.`);
  }
  return { ...images, provenance: readImageProvenance(o.ctx, enclaveImageDigest, proxyImageDigest) };
}

/**
 * build.sh's record of what went into the image, completed with the identities only the push knows. The
 * digests are the one image identity a `--force` timestamped tag can't blur.
 */
function readImageProvenance(
  ctx: PortalContext,
  enclaveImageDigest: string,
  proxyImageDigest: string,
): ImageProvenance {
  const file = path.join(ENCLAVE_DIR, 'build-provenance.json');
  const built = JSON.parse(readFileSync(file, 'utf8')) as Pick<
    ImageProvenance,
    'sourceHash' | 'sourceDateEpoch' | 'imageId'
  >;
  return { ...built, l1ChainId: ctx.l1ChainId, enclaveImageDigest, proxyImageDigest };
}

async function ensureHost(
  ec2: EC2Client,
  ssm: SSMClient,
  o: { nameTag: string; launchTemplateId: string },
): Promise<string> {
  const existing = await findRunningHost(ec2, o.nameTag);
  if (existing) {
    console.log(`Reusing running host ${existing} (${o.nameTag}).`);
    return existing;
  }
  console.log(`No running host tagged ${o.nameTag}; launching from template ${o.launchTemplateId}...`);
  const instanceId = await launchHost(ec2, {
    launchTemplateId: o.launchTemplateId,
    nameTag: o.nameTag,
    tier: 'tee-host',
  });
  console.log(`  launched ${instanceId}; waiting for SSM registration...`);
  await waitFor(`${instanceId} to register with SSM`, 60, 10_000, () => isSsmOnline(ssm, instanceId));
  return instanceId;
}

/**
 * The SSM agent answers seconds after boot, but the launch template's user-data spends the following
 * ~minute installing docker, nitro-cli and the allocator. Staging before that lands fails inside
 * host_stage.sh with "docker: command not found".
 */
async function waitProvisioned(ssm: SSMClient, instanceId: string): Promise<void> {
  const probe = [
    'set -euo pipefail',
    'cloud-init status --wait >/dev/null 2>&1 || true',
    'command -v docker',
    'command -v nitro-cli',
    '',
  ].join('\n');
  await runHostScript(
    ssm,
    instanceId,
    { files: { 'wait_provisioned.sh': probe }, entrypoint: 'wait_provisioned.sh' },
    { comment: 'oxide: wait for host provisioning', timeoutSeconds: 900 },
  );
}

/** Ship host_stage.sh + the three unit files and run them, returning the measurement the host reports. */
async function stageOnHost(
  ssm: SSMClient,
  instanceId: string,
  images: StagedImages,
  version: string,
): Promise<HostDeploy> {
  const files: Record<string, string> = {
    'host_stage.sh': readFileSync(path.join(ENCLAVE_DIR, 'aws', 'host_stage.sh'), 'utf8'),
  };
  for (const unit of UNITS) {
    files[`systemd/${unit}`] = readFileSync(path.join(ENCLAVE_DIR, 'systemd', unit), 'utf8');
  }
  const stdout = await runHostScript(
    ssm,
    instanceId,
    {
      files,
      entrypoint: 'host_stage.sh',
      env: {
        AWS_DEFAULT_REGION: DEFAULT_REGION,
        IMAGE_URI: images.enclaveImageUri,
        PROXY_IMAGE_URI: images.proxyImageUri,
      },
      workDirPaths: { UNITS_DIR: 'systemd' },
    },
    { comment: `oxide: deploy ${version} ${images.tag}` },
  );
  return parseHostDeploy(stdout);
}

async function isHealthy(healthUrl: string): Promise<boolean> {
  try {
    const res = await fetch(healthUrl);
    return res.ok && (await res.text()).includes('OK');
  } catch {
    return false;
  }
}

async function waitFor(
  what: string,
  attempts: number,
  intervalMs: number,
  ready: () => Promise<boolean>,
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (await ready()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${what}.`);
}

/** ECR login and image pushes traverse the network, so one transient blip shouldn't abort a deep run. */
async function withRetry<T>(label: string, attempt: () => T): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return attempt();
    } catch (err) {
      if (i >= RETRY_DELAYS_MS.length) {
        throw err;
      }
      const delay = RETRY_DELAYS_MS[i]!;
      console.log(`  ${label} failed (attempt ${i + 1}/${RETRY_DELAYS_MS.length + 1}) — retrying in ${delay / 1000}s`);
      await sleep(delay);
    }
  }
}

function runOrThrow(cmd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
  const res = spawnSync(cmd, [...args], { stdio: 'inherit', env });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (${res.status ?? `signal ${res.signal}`}).`);
  }
}

/** ECR's immutable manifest digest for a tag — what the host actually pulls. Undefined when absent. */
function ecrDigest(repository: string, tag: string): string | undefined {
  const res = spawnSync(
    'aws',
    [
      'ecr',
      'describe-images',
      '--repository-name',
      repository,
      '--image-ids',
      `imageTag=${tag}`,
      '--query',
      'imageDetails[0].imageDigest',
      '--output',
      'text',
    ],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) {
    return undefined;
  }
  const digest = res.stdout.trim();
  return digest && digest !== 'None' ? digest : undefined;
}

/** Authorise the local docker daemon against ECR, keeping the token off argv. */
function ecrLogin(registry: string): void {
  const password = execFileSync('aws', ['ecr', 'get-login-password'], { encoding: 'utf8' }).trim();
  const res = spawnSync('docker', ['login', '--username', 'AWS', '--password-stdin', registry], {
    input: password,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (res.status !== 0) {
    throw new Error(`docker login to ${registry} failed.`);
  }
}

const registryOf = (uri: string): string => uri.split('/')[0]!;
const repositoryOf = (uri: string): string => uri.slice(uri.indexOf('/') + 1);

runAsScript(import.meta.url, run);
