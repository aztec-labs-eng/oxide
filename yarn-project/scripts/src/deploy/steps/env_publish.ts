import { isAwsEnv, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/aws_env.js';
import { EnvState, ccipGatewayUrl } from '@oxide/deploy-lib/env_state.js';

import { runAsScript } from '../../lib/entrypoint.js';
import { type SharedConfig, ZERO_ADDRESS, publishEnvRegistry } from '../../lib/env_registry.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Assemble the published `shared` block from env SSM: env contracts, shared L1 handles (chain id,
 * token, certManager, nitroValidator), and the ENS + service endpoints. Linked-lib addresses fall
 * back to the zero address on envs deployed before they were captured; ENS/URL fields are empty
 * until provisioned.
 */
async function buildSharedConfig(state: EnvState): Promise<SharedConfig> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env-contracts step first.');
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
    accountRegistry: contracts.accountRegistry,
    paymaster: contracts.paymaster,
    accountFactory: contracts.accountFactory,
    resolverProofVerifier: contracts.resolverProofVerifier,
    depositFeeStore: contracts.depositFeeStore,
    entryPoint: contracts.entryPoint,
    sipaFactory: contracts.sipaFactory ?? ZERO_ADDRESS,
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
 * Publishes the env's `shared` block to `<env>.json`, preserving every `versions.*` entry. Run after
 * the env contracts (and, for a complete block, after ENS + service hosting).
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`env-publish: requires an AWS env (dev/staging/prod), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);
  const key = parseStringFlag(process.argv, 'key') ?? `${env}.json`;

  const [shared, bucket, distributionId] = await Promise.all([
    buildSharedConfig(state),
    state.envRegistryBucket(),
    state.envRegistryCloudfrontId(),
  ]);

  await publishEnvRegistry({
    bucket,
    distributionId,
    key,
    label: 'env-shared',
    mutate: registry => {
      registry.shared = shared;
    },
  });

  console.log(`\nPublished shared block to s3://${bucket}/${key}.`);
}

runAsScript(import.meta.url, run);
