import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { EthAddress } from '@aztec/stdlib/block';

import type { DeploymentEnv } from '@oxide/deploy-lib/deployment_env.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import type { PortalContext } from '@oxide/oxide-lib/types.js';

/**
 * Portal context for the target enclave, from the same env vars the enclave itself boots with. Fabricated data
 * binds this context (deposit hashes, note siloing, approval slots), so it must match the target exactly. Missing
 * vars fall back to these fixed local-dev values, which no deployed enclave accepts.
 */
export const LOCAL_DEV_PORTAL_ENV = {
  PORTAL_ADDRESS: '0x1111111111111111111111111111111111111111',
  L1_CHAIN_ID: '31337',
  L2_TOKEN_ADDRESS: '0x0000000000000000000000000000000000000000000000000000000000001234',
  ROLLUP_VERSION: '1',
} as const;

/**
 * Resolve the portal context (and TEE_ENCLAVE_HTTP_URL) for a deployed version from SSM, exporting the same env
 * vars the enclave booted with so `portalContextFromEnv` works unchanged. Explicitly exported env vars win. Reads
 * only SSM parameters — never the deployer secret. AWS credentials themselves stay ambient (profile / SSO).
 */
export async function hydratePortalEnvFromAws(deploymentEnv: DeploymentEnv, version: string): Promise<void> {
  const st = VersionState.forDeploymentEnv(deploymentEnv, version);
  const [chainId, aztecDeployment, portal, l2Token, enclaveUrl] = await Promise.all([
    st.chainId(),
    st.getAztecDeployment(),
    st.getPortal(),
    st.getL2Token(),
    st.getEnclaveUrl(),
  ]);
  // Use the resolved version baked into the enclave, not the optional deployment drift pin.
  const rollupVersion = aztecDeployment?.rollupVersion;
  if (!portal || !l2Token || !rollupVersion) {
    throw new Error(
      `version ${deploymentEnv}/${version} is missing portal/l2-token/aztec-deployment.rollupVersion in SSM — not fully deployed?`,
    );
  }
  const setIfUnset = (name: string, value: string) => {
    process.env[name] ??= value;
  };
  setIfUnset('PORTAL_ADDRESS', portal);
  setIfUnset('L1_CHAIN_ID', chainId);
  setIfUnset('L2_TOKEN_ADDRESS', l2Token);
  setIfUnset('ROLLUP_VERSION', rollupVersion);
  if (enclaveUrl) {
    setIfUnset('TEE_ENCLAVE_HTTP_URL', enclaveUrl);
  }
}

export function portalContextFromEnv(): { portalContext: PortalContext; usedDefaults: boolean } {
  const usedDefaults = ['PORTAL_ADDRESS', 'L1_CHAIN_ID', 'L2_TOKEN_ADDRESS', 'ROLLUP_VERSION'].some(
    name => !process.env[name],
  );
  const get = (name: keyof typeof LOCAL_DEV_PORTAL_ENV) => process.env[name] || LOCAL_DEV_PORTAL_ENV[name];
  return {
    portalContext: {
      l1Portal: EthAddress.fromString(get('PORTAL_ADDRESS')),
      l1ChainId: BigInt(get('L1_CHAIN_ID')),
      l2Portal: AztecAddress.fromStringUnsafe(get('L2_TOKEN_ADDRESS')),
      rollupVersion: BigInt(get('ROLLUP_VERSION')),
    },
    usedDefaults,
  };
}
