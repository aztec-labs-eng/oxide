import {
  type Plan,
  type StateFile,
  createAwsBackend,
  deploymentScope,
  readUnfinishedPlan,
  validateState,
} from 'etherplan';
import path from 'node:path';

import { output, requireValue, root, stringField } from '../lib/commands.js';
import type { UnitResult } from '../lib/unit_result.js';
import { readJson } from '../names/common.js';

// The state of the deployment root in its backend: the scope that run_deployment_root gives to Etherplan.
function rootBackend(environment: string, chain: Plan['chain']) {
  const backendFile = output('bash', [
    path.join(root, 'deployer/bash/etherplan/etherplan_backend_config.sh'),
    'deployment',
    environment,
  ]);
  requireValue(backendFile, 'the deployment root needs an Etherplan backend');
  const config = readJson(backendFile, 'Etherplan backend config');
  process.env.AWS_REGION = stringField(config.region, 'backend region');
  const backend = createAwsBackend({
    tableName: stringField(config.tableName, 'backend table'),
    kmsKeyId: stringField(config.kmsKeyId, 'backend key'),
    bucket: stringField(config.bucket, 'backend bucket'),
  });
  return { backend, scope: deploymentScope(config.scope, chain) };
}

export async function readRootState(environment: string, chain: Plan['chain']): Promise<StateFile | null> {
  const { backend, scope } = rootBackend(environment, chain);
  const stored = await backend.stateStore.read(scope);
  return stored ? validateState(stored.value) : null;
}

export async function readRootUnfinishedPlan(environment: string, chain: Plan['chain']): Promise<Plan | null> {
  const { backend, scope } = rootBackend(environment, chain);
  requireValue(backend.planStore, 'the root backend needs a plan store');
  return (
    (await readUnfinishedPlan({ scope, journalStore: backend.journalStore, planStore: backend.planStore }))?.plan ??
    null
  );
}

// Etherplan writes the state only after each action of a plan has settled and all its desired conditions pass
// together, and it then names that plan. Thus a state that names the applied plan is the completed result of it. An
// interrupted apply leaves the state of an earlier plan, and no record comes from that.
export function requireRootResult(plan: Plan, state: StateFile | null): StateFile {
  requireValue(state, 'the deployment root has no completed apply');
  requireValue(
    state.chain.id === plan.chain.id && state.chain.genesisHash.toLowerCase() === plan.chain.genesisHash.toLowerCase(),
    'the state of the deployment root belongs to another chain than the applied plan',
  );
  requireValue(
    state.lastPlanHash === plan.planHash,
    `the state of the deployment root is the result of plan ${state.lastPlanHash}, not the result of the applied ` +
      `plan ${plan.planHash}; apply the plan to its end before publication`,
  );
  return state;
}

// The part of the root result that one module instance owns. The plan gives the root ID of each resource name.
export function unitResult(plan: Plan, state: StateFile, module: string, key?: string): UnitResult {
  const name = key === undefined ? module : `${module}[${key}]`;
  const instance = plan.modules?.instances.find(
    ({ path: [first, index, ...nested] }) =>
      first === module &&
      nested.length === 0 &&
      (key === undefined ? index === undefined : typeof index === 'object' && index.key === key),
  );
  requireValue(instance, `the root plan has no module ${name}`);
  return Object.fromEntries(
    Object.entries(instance.resources).map(([kind, ids]) => [
      kind,
      Object.fromEntries(
        Object.entries(ids).map(([resource, id]) => {
          const result = state.resources[id];
          requireValue(result, `the root state has no ${id} of module ${name}`);
          return [resource, result];
        }),
      ),
    ]),
  );
}
