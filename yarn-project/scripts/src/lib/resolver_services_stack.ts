import { EthAddress } from '@aztec/foundation/eth-address';

import { cliCredentialProvider } from '@oxide/deploy-lib/credentials.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { reclaimLambdaEnis } from '@oxide/deploy-lib/lambda_eni.js';
import type { ResolverState, StagedServices } from '@oxide/deploy-lib/resolver_state.js';
import { depositTokensFor } from '@oxide/l1-contracts';

import { EC2Client } from '@aws-sdk/client-ec2';

import { ensureImage } from '../deploy/ensure_image.js';
import { requireOutput, runTerraform } from '../deploy/terraform.js';

const UNSET_ADDRESS = '0x0000000000000000000000000000000000000000';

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
  // Destroy consumes none of these values, but Terraform still needs one for every declared variable. A retry runs
  // after earlier destroy steps removed the shared handles, so absent inputs become valid placeholders here instead of
  // stopping a destroy that has nothing left to read.
  const [contracts, l1RpcUrl, portalToken, chainId] = await Promise.all([
    state.getContracts(),
    state.getL1RpcUrl(),
    state.getToken(),
    state.getChainId(),
  ]);
  runTerraform({
    root: 'resolver',
    env: state.env,
    action: 'destroy',
    // prettier-ignore
    vars: {
      'env_name': state.env,
      'resolver_gateway_image': 'unused-on-destroy',
      'account_registry_address': contracts?.accountRegistry ?? UNSET_ADDRESS,
      'deposit_tokens': depositTokens(chainId, portalToken),
      'l1_rpc_url': l1RpcUrl ?? 'https://unused-on-destroy.invalid',
    },
  });
  await reclaimGatewayInterfaces(state);
  for (const name of await state.clearStagedServices()) {
    console.error(`Cleared stale resolver service marker ${name}.`);
  }
}

function depositTokens(chainId: string | undefined, portalToken: string | undefined): string {
  if (!chainId || !portalToken) {
    return '';
  }
  return depositTokensFor(BigInt(chainId), EthAddress.fromString(portalToken)).join(',');
}

/**
 * The gateway's security group belongs to the resolver bootstrap tree, which a later destroy step removes. Lambda
 * releases a deleted function's interfaces asynchronously, so that step fails unless they are reclaimed here, where the
 * function was just destroyed and the wait costs nothing.
 */
async function reclaimGatewayInterfaces(state: ResolverState): Promise<void> {
  const [securityGroupId, functionName] = await Promise.all([
    state.getGatewaySecurityGroupId(),
    state.getGatewayFunctionName(),
  ]);
  if (!securityGroupId || !functionName) {
    console.error('No recorded resolver gateway handles; its network interfaces are already reclaimed.');
    return;
  }
  const ec2 = new EC2Client({ region: state.config.region, credentials: cliCredentialProvider() });
  await reclaimLambdaEnis(ec2, { securityGroupId, functionName });
}
