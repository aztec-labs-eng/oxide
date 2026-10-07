import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { EthAddress } from '@aztec-labs/stdlib/block';

import type { DeploymentEnv } from '@oxide/deploy-lib/deployment_env.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';

/**
 * Portal context for the target deployment. The fabricated data binds it, so it must name the portal the fleet
 * actually serves. Missing vars fall back to these fixed local-dev values.
 */
export const LOCAL_DEV_PORTAL_ENV = {
  PORTAL_ADDRESS: '0x1111111111111111111111111111111111111111',
  L1_CHAIN_ID: '31337',
  L2_TOKEN_ADDRESS: '0x0000000000000000000000000000000000000000000000000000000000001234',
  ROLLUP_VERSION: '1',
  TEE_REGISTRY_ADDRESS: '0x3333333333333333333333333333333333333333',
} as const;

/**
 * Resolve the portal domain (and TEE_ENCLAVE_HTTP_URL) for a deployed version from SSM into the env vars
 * `portalDomainFromEnv` reads. Explicit env vars win. Reads only SSM parameters, never the deployer secret.
 */
export async function hydratePortalEnvFromAws(deploymentEnv: DeploymentEnv, version: string): Promise<void> {
  const st = VersionState.forDeploymentEnv(deploymentEnv, version);
  const [chainId, aztecDeployment, portal, l2Token, teeRegistry, enclaveUrl] = await Promise.all([
    st.chainId(),
    st.getAztecDeployment(),
    st.getPortal(),
    st.getL2Token(),
    st.getTeeRegistry(),
    st.getEnclaveUrl(),
  ]);
  // Use the resolved version baked into the enclave, not the optional deployment drift pin.
  const rollupVersion = aztecDeployment?.rollupVersion;
  if (!portal || !l2Token || !teeRegistry || !rollupVersion) {
    throw new Error(
      `version ${deploymentEnv}/${version} is missing portal/l2-token/tee-registry/aztec-deployment.rollupVersion in SSM — not fully deployed?`,
    );
  }
  const setIfUnset = (name: string, value: string) => {
    process.env[name] ??= value;
  };
  setIfUnset('PORTAL_ADDRESS', portal);
  setIfUnset('L1_CHAIN_ID', chainId);
  setIfUnset('L2_TOKEN_ADDRESS', l2Token);
  setIfUnset('TEE_REGISTRY_ADDRESS', teeRegistry);
  setIfUnset('ROLLUP_VERSION', rollupVersion);
  if (enclaveUrl) {
    setIfUnset('TEE_ENCLAVE_HTTP_URL', enclaveUrl);
  }
}

export function portalDomainFromEnv(): { portalDomain: PortalDomain; usedDefaults: boolean } {
  const usedDefaults = Object.keys(LOCAL_DEV_PORTAL_ENV).some(name => !process.env[name]);
  const get = (name: keyof typeof LOCAL_DEV_PORTAL_ENV) => process.env[name] || LOCAL_DEV_PORTAL_ENV[name];
  return {
    portalDomain: {
      l1Portal: EthAddress.fromString(get('PORTAL_ADDRESS')),
      l1ChainId: BigInt(get('L1_CHAIN_ID')),
      l2Token: AztecAddress.fromStringUnsafe(get('L2_TOKEN_ADDRESS')),
      teeRegistry: EthAddress.fromString(get('TEE_REGISTRY_ADDRESS')),
      rollupVersion: BigInt(get('ROLLUP_VERSION')),
    },
    usedDefaults,
  };
}
