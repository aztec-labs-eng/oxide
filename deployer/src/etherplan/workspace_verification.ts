import { createAwsBackend, deploymentScope, hashJson } from 'etherplan';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { address, bytes32, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';

type Json = Record<string, unknown>;

// A successful send job supplies the expected hash. Verification cannot turn a new deploy into a send.
export function requireWorkspaceUnit(
  plan: Json,
  state: Json,
  localPlan: Json,
  project: string,
  workspace: string,
  expectedHash: string,
): Record<string, string> {
  const expected = workspaceResources(plan, state, project, workspace, expectedHash);
  requireValue(Array.isArray(localPlan.resources), 'unit verification plan has no resources');
  const actual = localPlan.resources.map(value => record(value, 'verified unit resource'));
  requireValue(new Set(actual.map(row => row.id)).size === actual.length, 'unit resource IDs are duplicated');
  requireValue(actual.length === Object.keys(expected).length, 'unit resource set differs from the workspace plan');
  for (const resource of actual) {
    requireValue(
      resource.action === 'reuse' && record(resource.observation, 'observation').status === 'verified',
      'unit verification must reuse every verified resource',
    );
    requireValue(
      String(expected[String(resource.id)]).toLowerCase() === String(resource.address).toLowerCase(),
      'unit address differs from the workspace plan',
    );
  }
  return Object.fromEntries(
    Object.entries(expected)
      .filter(([id]) => id.startsWith('contract:'))
      .map(([id, at]) => [id.slice('contract:'.length), at]),
  );
}

function workspaceResources(
  plan: Json,
  state: Json,
  project: string,
  workspace: string,
  expectedHash: string,
): Record<string, string> {
  requireValue(plan.planHash === expectedHash, 'workspace plan hash differs');
  requireValue(state.lastPlanHash === expectedHash, 'unit state has no completed workspace plan');
  const metadata = record(plan.workspace, 'workspace metadata');
  requireValue(Array.isArray(metadata.units), 'workspace plan has no units');
  const units = metadata.units.map(value => record(value, 'workspace unit'));
  const found = units.filter(unit => unit.project === project && unit.workspace === workspace);
  requireValue(found.length === 1, 'workspace plan has no single matching unit');
  const key = stringField(found[0]!.key, 'unit key');
  requireValue(Array.isArray(plan.resources), 'workspace plan has no resources');
  const expected = Object.fromEntries(
    plan.resources
      .map(value => record(value, 'workspace resource'))
      .filter(value => String(value.id).split(':')[1]?.startsWith(`${key}__`))
      .map(value => [
        String(value.id).replace(`:${key}__`, ':'),
        stringField(value.address, 'resource address', address),
      ]),
  );
  return expected;
}
export function completedWorkspaceContracts(
  plan: Json,
  state: Json,
  project: string,
  workspace: string,
  expectedHash: string,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(workspaceResources(plan, state, project, workspace, expectedHash))
      .filter(([id]) => id.startsWith('contract:'))
      .map(([id, at]) => [id.slice('contract:'.length), at]),
  );
}
function checkedPlan(value: unknown, expectedHash: string): Json {
  const plan = record(value, 'workspace plan');
  const { planHash, ...fields } = plan;
  requireValue(planHash === expectedHash && hashJson(fields) === expectedHash, 'workspace plan content hash differs');
  return plan;
}

export async function workspaceUnitState(
  project: string,
  workspace: string,
  expectedHash: string,
): Promise<{ plan: Json; state: Json }> {
  stringField(expectedHash, 'workspace plan hash', bytes32);
  const configFile = run('bash', [
    'deployer/bash/etherplan/etherplan_backend_config.sh',
    project,
    workspace,
  ]).stdout.trim();
  if (!configFile) {
    const directory = path.join(root, 'etherplan', project, '.etherplan', workspace);
    return {
      plan: checkedPlan(
        parseJson(readFileSync(path.join(directory, 'plans', `${expectedHash}.json`)), 'workspace plan'),
        expectedHash,
      ),
      state: record(parseJson(readFileSync(path.join(directory, 'state.json')), 'unit state'), 'unit state'),
    };
  }
  const config = record(parseJson(readFileSync(configFile), 'backend config'), 'backend config');
  const backend = createAwsBackend({
    tableName: stringField(config.tableName, 'tableName'),
    bucket: stringField(config.bucket, 'bucket'),
    kmsKeyId: stringField(config.kmsKeyId, 'kmsKeyId'),
  });
  const { chain } = deployEnvironment();
  const scope = deploymentScope(config.scope, { id: chain.chainId, genesisHash: chain.genesisHash as `0x${string}` });
  const [state, plan] = await Promise.all([
    backend.stateStore.read(scope),
    backend.planStore!.read(scope, expectedHash as `0x${string}`),
  ]);
  return { state: record(state?.value, 'unit state'), plan: checkedPlan(plan, expectedHash) };
}

export async function verifyWorkspaceUnit(args: string[]): Promise<void> {
  const [project, workspace, expectedHash, file, ...extra] = args;
  requireValue(
    project && workspace && expectedHash && file && extra.length === 0,
    'usage: verify_workspace_unit PROJECT WORKSPACE PLAN_HASH UNIT_PLAN_JSON',
  );
  const { plan, state } = await workspaceUnitState(project, workspace, expectedHash);
  const local = record(parseJson(readFileSync(file), 'unit verification plan'), 'unit verification plan');
  console.log(JSON.stringify(requireWorkspaceUnit(plan, state, local, project, workspace, expectedHash)));
}
