import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { type SharedConfig, publishEnvRegistry } from '../../lib/env_registry.js';
import { EnvState, ccipGatewayUrl } from '../../lib/env_state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * Publishes the env's `shared` block to `<env>.json`, preserving every `versions.*` entry. Reads the
 * env contract addresses + ENS + service endpoints from shared SSM; fields not yet provisioned stay
 * empty. Run after the env contracts (and, for a complete block, after ENS + service hosting).
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  if (!isAwsEnv(env)) {
    throw new Error(`env-publish: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);
  const key = parseStringFlag(process.argv, 'key') ?? `${env}.json`;

  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env-contracts step first.');
  }
  const [ensDomain, ensNode, resolverBase, accountUrl, bucket, distributionId] = await Promise.all([
    state.getEnsDomain(),
    state.getEnsNode(),
    state.getResolverServiceUrl(),
    state.accountServiceUrl(),
    state.envRegistryBucket(),
    state.envRegistryCloudfrontId(),
  ]);

  const shared: SharedConfig = {
    ...contracts,
    ensDomain: ensDomain ?? '',
    ensNode: ensNode ?? '',
    resolverGatewayUrl: resolverBase ? ccipGatewayUrl(resolverBase) : '',
    accountServiceUrl: accountUrl ?? '',
  };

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
