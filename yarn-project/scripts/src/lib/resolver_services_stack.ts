import { EthAddress } from '@aztec/foundation/eth-address';

import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import type { ResolverState, StagedServices } from '@oxide/deploy-lib/resolver_state.js';
import { depositTokensFor } from '@oxide/l1-contracts';

import { ensureImage } from '../deploy/ensure_image.js';
import { requireOutput, runTerraform } from '../deploy/terraform.js';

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

  const images = {
    resolverImage: ensureImage({ name: 'resolver-service', remoteUri: resolverUri, force: opts.force }),
    accountImage: profile.deploysAccountAbstraction
      ? ensureImage({ name: 'account-service', remoteUri: accountUri, force: opts.force })
      : '',
  };
  console.error(
    `Service images: resolver=${images.resolverImage}${images.accountImage ? ` account=${images.accountImage}` : ''}`,
  );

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
