import { EthAddress } from '@aztec/foundation/eth-address';

import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import type { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { depositTokensFor } from '@oxide/l1-contracts';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireOutput, runTerraform } from '../deploy/terraform.js';

/**
 * Builds the deployment env's service images and converges `infra/deployment-env` from them.
 *
 * The order is forced by the gateway: it runs a container image, so the image has to exist before
 * Terraform can converge the function. The service host has no such dependency — it is launched from
 * the bootstrap's template and configured afterwards over SSM — but both live in one root, so one
 * apply covers them.
 *
 * Run by the deployment env deploy (04-services) and again by each version's resolver cutover, which
 * supplies that version's image. Both pass an image, so neither run can leave the gateway absent.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const IMAGES_SCRIPT = path.join(REPO_ROOT, 'deploy', 'service-images-stage.sh');

export interface ServiceImages {
  tag: string;
  /** Empty on deployment envs that deploy no ERC-4337 stack. */
  accountImage: string;
  resolverImage: string;
}

export interface DeploymentEnvStack {
  images: ServiceImages;
  serviceHostInstanceId: string;
}

export async function applyDeploymentEnvStack(
  state: DeploymentEnvState,
  opts: { force: boolean },
): Promise<DeploymentEnvStack> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded — run the deployment-env 01-contracts step first.');
  }
  const profile = profileFor(state.deploymentEnv);
  const [accountUri, resolverUri, l1RpcUrl, portalToken, chainId] = await Promise.all([
    state.ecrAccountServiceUri(),
    state.ecrResolverServiceUri(),
    state.l1RpcUrl(),
    state.token(),
    state.chainId(),
  ]);

  const images = buildServiceImages({
    deploymentEnv: state.deploymentEnv,
    stageAccount: profile.deploysAccountAbstraction,
    accountUri,
    resolverUri,
    force: opts.force,
  });
  console.error(`Service images: tag=${images.tag}`);

  const outputs = runTerraform({
    root: 'deployment-env',
    deploymentEnv: state.deploymentEnv,
    vars: {
      deployment_env_name: state.deploymentEnv,
      resolver_gateway_image: images.resolverImage,
      account_registry_address: contracts.accountRegistry,
      deposit_tokens: depositTokensFor(BigInt(chainId), EthAddress.fromString(portalToken)).join(','),
      // Written into the gateway's function environment, so it reaches Terraform state. See
      // infra/deployment-env/README.md — the fix is a secret-id indirection in resolver-service.
      l1_rpc_url: l1RpcUrl,
      enable_service_host: profile.stagesServices,
    },
  });

  return {
    images,
    serviceHostInstanceId: requireOutput<string>(outputs, 'service_host_instance_id', 'deployment-env'),
  };
}

function buildServiceImages(opts: {
  deploymentEnv: string;
  stageAccount: boolean;
  accountUri: string;
  resolverUri: string;
  force: boolean;
}): ServiceImages {
  const result = spawnSync('bash', [IMAGES_SCRIPT], {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: {
      ...process.env,
      DEPLOYMENT_ENV_NAME: opts.deploymentEnv,
      STAGE_ACCOUNT: opts.stageAccount ? 'true' : 'false',
      ACCOUNT_SERVICE_URI: opts.accountUri,
      RESOLVER_SERVICE_URI: opts.resolverUri,
      FORCE: opts.force ? 'true' : 'false',
    },
  });
  if (result.status !== 0) {
    throw new Error(`service-images-stage.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
  }
  const lines = result.stdout
    .toString()
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  let parsed: Partial<ServiceImages>;
  try {
    parsed = JSON.parse(last ?? '') as Partial<ServiceImages>;
  } catch {
    throw new Error(`service-images-stage.sh emitted no JSON result line (got: ${last?.slice(0, 200)})`);
  }
  if (!parsed.tag || !parsed.resolverImage) {
    throw new Error('service-images-stage.sh result missing tag/resolverImage.');
  }
  return { tag: parsed.tag, accountImage: parsed.accountImage ?? '', resolverImage: parsed.resolverImage };
}
