import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { VersionState } from '../../lib/state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * The TS owns the version state: it resolves the portal context (portal, l2-token, chain id, rollup
 * version) and the shared ECR + launch-template handles from SSM, gates on idempotency, then hands
 * them to `deploy/enclave-stage.sh` — the genuinely-shell host orchestration (docker build + ECR
 * push, EC2 launch/reuse, EIF build on the Nitro host over SSM, /health gate). The stage script emits
 * `{pcr0, enclaveUrl, eifSha256, instanceId}` as JSON, which this parses and writes back to version SSM.
 *
 * Idempotent on `enclave-url`: re-running is a no-op unless --force (which rebuilds the image and
 * re-stages the existing host).
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const STAGE_SCRIPT = path.join(REPO_ROOT, 'deploy', 'enclave-stage.sh');

interface StageResult {
  pcr0: string;
  enclaveUrl: string;
  eifSha256: string;
  instanceId: string;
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
    LAUNCH_TEMPLATE_ID: launchTemplateId,
    FORCE: force ? 'true' : 'false',
  };

  const result = spawnSync('bash', [STAGE_SCRIPT], { env: stageEnv, stdio: ['inherit', 'pipe', 'inherit'] });
  if (result.status !== 0) {
    throw new Error(`enclave-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  const stage = parseStageOutput(result.stdout.toString());

  await state.setPcr0(stage.pcr0);
  await state.setEnclaveUrl(stage.enclaveUrl);

  console.error(
    `\nEnclave staged for '${version}': pcr0=${stage.pcr0} url=${stage.enclaveUrl} ` +
      `eifSha256=${stage.eifSha256} host=${stage.instanceId}`,
  );
}

function parseStageOutput(stdout: string): StageResult {
  const line = stdout.trim().split('\n').filter(Boolean).pop();
  if (!line) {
    throw new Error('enclave-stage.sh produced no JSON output.');
  }
  let parsed: Partial<StageResult>;
  try {
    parsed = JSON.parse(line) as Partial<StageResult>;
  } catch {
    throw new Error(`enclave-stage.sh output is not JSON: ${line}`);
  }
  for (const field of ['pcr0', 'enclaveUrl', 'eifSha256', 'instanceId'] as const) {
    if (!parsed[field]) {
      throw new Error(`enclave-stage.sh JSON missing '${field}': ${line}`);
    }
  }
  return parsed as StageResult;
}

runAsScript(import.meta.url, run);
