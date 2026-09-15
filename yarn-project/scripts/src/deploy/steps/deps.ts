import type { DeploymentEnv } from '@oxide/deploy-lib/deployment_env.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { type AztecDeployment, VersionState } from '@oxide/deploy-lib/state.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { readAztecNodeInfo } from '../resolve_aztec_deployment.js';

/** The reads a deploy makes against the Aztec node. A rehearsal answers them from its fixture. */
export interface AztecDiscovery {
  nodeInfo(nodeUrl: string, apiKey?: string): Promise<AztecDeployment>;
  provenCheckpoint(nodeUrl: string, apiKey?: string): Promise<number>;
}

/**
 * What the orchestrator builds once and hands to the L1 steps: the two state repositories, the Aztec node reads
 * and, for a rehearsal, a directory under `l1-contracts/out` and `l1-contracts/broadcast` that keeps its forge
 * outputs apart from a live run's.
 */
export interface StepDeps {
  versionState?: VersionState;
  envState?: DeploymentEnvState;
  aztec?: AztecDiscovery;
  forgeOutDir?: string;
}

export const liveAztecDiscovery: AztecDiscovery = {
  nodeInfo: readAztecNodeInfo,
  async provenCheckpoint(nodeUrl, apiKey) {
    return Number(await createNodeClient({ url: nodeUrl, apiKey }).getCheckpointNumber('proven'));
  },
};

export function liveDeps(deploymentEnv: DeploymentEnv, version?: string): StepDeps {
  return {
    versionState: version === undefined ? undefined : VersionState.forDeploymentEnv(deploymentEnv, version),
    envState: DeploymentEnvState.forDeploymentEnv(deploymentEnv),
    aztec: liveAztecDiscovery,
  };
}
