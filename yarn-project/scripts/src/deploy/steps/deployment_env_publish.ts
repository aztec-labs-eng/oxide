import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';

import { publishDeploymentEnvManifest, readSharedConfig } from '../../lib/deployment_env_manifest.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Publishes the deployment env's `shared` block to `<deployment-env>.json`, preserving every `versions.*`
 * entry. Run after the deployment env contracts (and, for a complete block, after ENS + service hosting).
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const key = parseStringFlag(process.argv, 'key') ?? `${deploymentEnv}.json`;

  const [shared, bucket, distributionId] = await Promise.all([
    readSharedConfig(state),
    state.deploymentEnvManifestBucket(),
    state.deploymentEnvManifestCloudfrontId(),
  ]);

  await publishDeploymentEnvManifest({
    bucket,
    distributionId,
    key,
    label: 'deployment-env-shared',
    mutate: manifest => {
      manifest.shared = shared;
    },
  });

  console.log(`\nPublished shared block to s3://${bucket}/${key}.`);
}

runAsScript(import.meta.url, run);
