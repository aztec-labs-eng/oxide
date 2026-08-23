import { EthAddress } from '@aztec/foundation/eth-address';

import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { ResolverState, StagedServices } from '@oxide/deploy-lib/resolver_state.js';
import { depositTokensFor } from '@oxide/l1-contracts';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireOutput, runTerraform } from '../deploy/terraform.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const IMAGES_SCRIPT = path.join(REPO_ROOT, 'deploy', 'build', 'service-images.sh');

interface ServiceImages {
  tag: string;
  accountImage: string;
  resolverImage: string;
}

export async function applyResolverServicesStack(
  state: ResolverState,
  opts: { force: boolean },
): Promise<StagedServices> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded — run the env registry-contracts step first.');
  }
  const profile = profileFor(state.env);
  const [accountUri, resolverUri, l1RpcUrl, portalToken, chainId] = await Promise.all([
    state.ecrAccountServiceUri(),
    state.ecrResolverServiceUri(),
    state.l1RpcUrl(),
    state.token(),
    state.chainId(),
  ]);

  const images = buildServiceImages({
    env: state.env,
    stageAccount: profile.deploysAccountAbstraction,
    accountUri,
    resolverUri,
    force: opts.force,
  });
  console.error(`Service images: tag=${images.tag}`);

  const outputs = runTerraform({
    root: 'resolver',
    env: state.env,
    // prettier-ignore
    vars: {
      'env_name': state.env,
      'resolver_gateway_image': images.resolverImage,
      'account_registry_address': contracts.accountRegistry,
      'deposit_tokens': depositTokensFor(BigInt(chainId), EthAddress.fromString(portalToken)).join(','),
      'l1_rpc_url': l1RpcUrl,
    },
  });

  return {
    serviceHostInstanceId: requireOutput<string>(outputs, 'service_host_instance_id', 'resolver'),
    resolverImage: images.resolverImage,
    accountImage: images.accountImage,
  };
}

export async function destroyResolverServicesStack(state: ResolverState): Promise<void> {
  const contracts = await state.getContracts();
  const [l1RpcUrl, portalToken, chainId] = await Promise.all([state.l1RpcUrl(), state.token(), state.chainId()]);
  runTerraform({
    root: 'resolver',
    env: state.env,
    action: 'destroy',
    // prettier-ignore
    vars: {
      'env_name': state.env,
      'resolver_gateway_image': 'unused-on-destroy',
      'account_registry_address': contracts?.accountRegistry ?? '0x0000000000000000000000000000000000000000',
      'deposit_tokens': depositTokensFor(BigInt(chainId), EthAddress.fromString(portalToken)).join(','),
      'l1_rpc_url': l1RpcUrl,
    },
  });
}

function buildServiceImages(opts: {
  env: string;
  stageAccount: boolean;
  accountUri: string;
  resolverUri: string;
  force: boolean;
}): ServiceImages {
  const result = spawnSync('bash', [IMAGES_SCRIPT], {
    stdio: ['inherit', 'pipe', 'inherit'],
    env: {
      ...process.env,
      ENV_NAME: opts.env,
      STAGE_ACCOUNT: opts.stageAccount ? 'true' : 'false',
      ACCOUNT_SERVICE_URI: opts.accountUri,
      RESOLVER_SERVICE_URI: opts.resolverUri,
      FORCE: opts.force ? 'true' : 'false',
    },
  });
  if (result.status !== 0) {
    throw new Error(`build/service-images.sh failed (exit ${result.status ?? 'signal ' + result.signal}).`);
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
    throw new Error(`build/service-images.sh emitted no JSON result line (got: ${last?.slice(0, 200)})`);
  }
  if (!parsed.tag || !parsed.resolverImage) {
    throw new Error('build/service-images.sh result missing tag/resolverImage.');
  }
  return { tag: parsed.tag, accountImage: parsed.accountImage ?? '', resolverImage: parsed.resolverImage };
}
