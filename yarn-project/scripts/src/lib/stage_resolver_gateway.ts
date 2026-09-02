import { EthAddress } from '@aztec/foundation/eth-address';

import type { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { depositTokensFor } from '@oxide/l1-contracts';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = path.join(REPO_ROOT, 'deploy');

/**
 * Resolves the substrate handles + resolver env `resolver-gateway-stage.sh` needs and runs it, creating or updating
 * the gateway function. Secret names are passed, never values — the function resolves them at cold start.
 */
export async function stageResolverGateway(
  state: DeploymentEnvState,
  opts: { force: boolean; serviceVersion?: string },
): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env 01-contracts step first.');
  }
  const [resolverUri, substrate, l1RpcUrl, portalToken, chainId, kmsKeyArn, otelEndpoint, deployLockBucket] =
    await Promise.all([
      state.ecrResolverServiceUri(),
      state.resolverGatewaySubstrate(),
      state.l1RpcUrl(),
      state.token(),
      state.chainId(),
      state.kmsKeyArn(),
      state.getOtelCollectorEndpoint(),
      // The deploy lock lives in the deployment-env manifest bucket (already deploy-role-writable) under a
      // dedicated key, rather than a new bucket, so this design needs no new S3 substrate.
      state.deploymentEnvManifestBucket(),
    ]);
  const secretIds = state.resolverGatewaySecretIds();
  const depositTokens = depositTokensFor(BigInt(chainId), EthAddress.fromString(portalToken));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DEPLOYMENT_ENV_NAME: state.deploymentEnv,
    FORCE: opts.force ? 'true' : 'false',
    RESOLVER_SERVICE_URI: resolverUri,
    FUNCTION_NAME: substrate.functionName,
    EXECUTION_ROLE_ARN: substrate.executionRoleArn,
    KMS_KEY_ARN: kmsKeyArn,
    SUBNET_IDS: substrate.subnetIds,
    SECURITY_GROUP_ID: substrate.securityGroupId,
    API_ENDPOINT: substrate.apiEndpoint,
    API_EXECUTION_ARN: substrate.apiExecutionArn,
    API_INTEGRATION_ID: substrate.apiIntegrationId,
    RESERVED_CONCURRENCY: substrate.reservedConcurrency,
    PROVISIONED_CONCURRENCY: substrate.provisionedConcurrency,
    DEPLOY_LOCK_BUCKET: deployLockBucket,
    SECRET_ID_PRIVATE_KEY: secretIds.privateKey,
    SECRET_ID_DB_URL: secretIds.dbUrl,
    SECRET_ID_REDIS_URL: secretIds.redisUrl,
    OXIDE_RESOLVER_ACCOUNT_REGISTRY_ADDRESS: contracts.accountRegistry,
    OXIDE_RESOLVER_SIPA_FACTORY_ADDRESS: contracts.sipaFactory,
    OXIDE_RESOLVER_L1_RPC_URL: l1RpcUrl,
    OXIDE_RESOLVER_DEPOSIT_TOKENS: depositTokens.join(','),
  };
  if (otelEndpoint) {
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = otelEndpoint;
    if (opts.serviceVersion) {
      env.OTEL_RESOURCE_ATTRIBUTES = `service.version=${opts.serviceVersion}`;
    }
  } else {
    console.error(`WARNING: no shared otel/collector-endpoint param — the resolver gateway will export no metrics.`);
  }

  const result = spawnSync('bash', [path.join(DEPLOY_DIR, 'resolver-gateway-stage.sh')], { stdio: 'inherit', env });
  if (result.status !== 0) {
    throw new Error(`resolver-gateway-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
}
