import type { Abi } from 'viem';

import { encodeConstructorArgs } from './encode.js';
import type { ContractDeployment, ContractSourceKind, DeploymentRecorder } from './types.js';

export interface DeploymentRecorderHandle {
  /** Pass this to the `deploy*` helpers; each appends its {@link ContractDeployment}. */
  recorder: DeploymentRecorder;
  /** Accumulated deployments, in deploy order. */
  deployments: ContractDeployment[];
}

/** Creates a recorder backed by a plain array the caller can read once deploys finish. */
export function createDeploymentRecorder(): DeploymentRecorderHandle {
  const deployments: ContractDeployment[] = [];
  return {
    recorder: deployment => {
      deployments.push(deployment);
    },
    deployments,
  };
}

export interface RecordContractSpec {
  name: string;
  fqn: string;
  /** Deployed address; `EthAddress`/viem address objects (with `toString`) or a plain string. */
  address: string | { toString(): string };
  abi: Abi;
  /** Constructor argument values, in declaration order. Omit for argless constructors. */
  args?: readonly unknown[];
  sourceKind?: ContractSourceKind;
}

/**
 * Records a deployed contract on `record` (no-op when `record` is undefined, so the deploy helpers
 * stay usable without verification wiring — local dev, tests). Encodes the constructor args from the
 * same ABI + values used to deploy, so the recorded encoding always matches what was deployed.
 */
export function recordContract(record: DeploymentRecorder | undefined, spec: RecordContractSpec): void {
  if (!record) {
    return;
  }
  record({
    name: spec.name,
    fqn: spec.fqn,
    address: typeof spec.address === 'string' ? spec.address : spec.address.toString(),
    constructorArgs: encodeConstructorArgs(spec.abi, spec.args ?? []),
    sourceKind: spec.sourceKind ?? 'foundry',
  });
}
