import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState, ccipGatewayUrl } from '@oxide/deploy-lib/deployment_env_state.js';

import { type SharedConfig, ZERO_ADDRESS, publishDeploymentEnvManifest } from '../../lib/deployment_env_manifest.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Assemble the published `shared` block from env SSM: deployment env contracts, shared L1 handles (chain id,
 * token, certManager, nitroValidator), and the ENS + service endpoints. The ZKTranscriptLib linked-lib address
 * falls back to the zero address on deployment envs deployed before it was captured; ENS/URL fields are empty
 * until provisioned.
 */
async function buildSharedConfig(state: DeploymentEnvState): Promise<SharedConfig> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env contracts step first.');
  }
  const [chainId, token, certManager, nitroValidator, ensDomain, ensNode, resolverBase, accountUrl] = await Promise.all(
    [
      state.chainId(),
      state.token(),
      state.certManager(),
      state.nitroValidator(),
      state.getEnsDomain(),
      state.getEnsNode(),
      state.getResolverServiceUrl(),
      state.accountServiceUrl(),
    ],
  );
  return {
    chainId,
    nameRegistry: contracts.nameRegistry,
    accountMetadataRegistry: contracts.accountMetadataRegistry,
    paymaster: contracts.paymaster,
    accountFactory: contracts.accountFactory,
    resolverProofVerifier: contracts.resolverProofVerifier,
    depositFeeStore: contracts.depositFeeStore,
    entryPoint: contracts.entryPoint,
    sipaFactory: contracts.sipaFactory,
    sipaResolver: contracts.sipaResolver,
    namePortal: contracts.namePortal ?? ZERO_ADDRESS,
    zkTranscriptLib: contracts.zkTranscriptLib ?? ZERO_ADDRESS,
    token,
    certManager,
    nitroValidator,
    ensDomain: ensDomain ?? '',
    ensNode: ensNode ?? '',
    resolverGatewayUrl: resolverBase ? ccipGatewayUrl(resolverBase) : '',
    accountServiceUrl: accountUrl ?? '',
  };
}

/**
 * Publishes the deployment env's `shared` block to `<deployment-env>.json`, preserving every `versions.*`
 * entry. Run after the deployment env contracts (and, for a complete block, after ENS + service hosting).
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const key = parseStringFlag(process.argv, 'key') ?? `${deploymentEnv}.json`;

  const [shared, bucket, distributionId] = await Promise.all([
    buildSharedConfig(state),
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
