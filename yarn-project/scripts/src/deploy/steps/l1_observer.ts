import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

export async function run(opts: StepOpts): Promise<void> {
  const state = DeploymentEnvState.forDeploymentEnv(opts.deploymentEnv);
  const [imageUri, config, kmsKeyArn, manifestUrl, otelEndpoint] = await Promise.all([
    state.ecrL1ObserverUri(),
    state.l1ObserverConfig(),
    state.kmsKeyArn(),
    state.deploymentEnvManifestUrl(),
    state.getOtelCollectorEndpoint(),
  ]);
  if (!otelEndpoint) {
    throw new Error('missing shared OTel collector endpoint');
  }
  const result = spawnSync('bash', [path.join(REPO_ROOT, 'deploy', 'l1-observer-stage.sh')], {
    stdio: 'inherit',
    env: {
      ...process.env,
      DEPLOYMENT_ENV_NAME: opts.deploymentEnv,
      EXECUTION_ROLE_ARN: config.executionRoleArn,
      FUNCTION_NAME: config.functionName,
      IMAGE_URI: imageUri,
      KMS_KEY_ARN: kmsKeyArn,
      MANIFEST_URL: manifestUrl,
      OTEL_ENDPOINT: otelEndpoint,
      SECURITY_GROUP_ID: config.securityGroupId,
      SUBNET_IDS: config.subnetIds,
    },
  });
  if (result.status !== 0) {
    throw new Error(`l1-observer-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal})`);
  }
}
