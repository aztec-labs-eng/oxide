import {
  type PreparedResource,
  type RecoveryRecord,
  type ResourceId,
  createAwsBackend,
  deploymentScope,
  graph,
  hashJson,
  loadArtifacts,
  loadSpec,
  prepareResources,
  readLocalJournal,
  readStoredJournal,
  validateState,
  verifyResource,
} from 'etherplan';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createPublicClient, http } from 'viem';

import { address, bytes32, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { rootUnitKey } from './root_connections.js';

type Json = Record<string, unknown>;

// A view has no independent ownership, journal, lock, or apply operation.
export function rootUnitView(
  plan: Json,
  state: Json,
  key: string,
  expectedHash: string,
  journalLength?: number,
): Record<string, Json> {
  const { planHash, ...fields } = plan;
  requireValue(planHash === expectedHash && hashJson(fields) === expectedHash, 'root plan content hash differs');
  requireValue(state.moduleRoot === true && state.lastPlanHash === expectedHash, 'root has no completed matching plan');
  if (journalLength !== undefined)
    requireValue(
      state.journalSequence === journalLength,
      'root has unfinished or later journal work; publication requires a complete root commit',
    );
  requireValue(Array.isArray(plan.resources), 'root plan has no resources');
  const stored = record(state.resources, 'root state resources');
  const resources = new Map(
    plan.resources.map(value => {
      const resource = record(value, 'root resource');
      return [String(resource.id), resource];
    }),
  );
  for (const [id, resource] of resources)
    requireValue(
      stored[id] &&
        String(record(stored[id], 'root state resource').address).toLowerCase() ===
          String(resource.address).toLowerCase(),
      `completed root is missing ${id}`,
    );
  const modules = record(plan.modules, 'root modules');
  requireValue(Array.isArray(modules.instances), 'root has no module instances');
  const instance = modules.instances
    .map(value => record(value, 'module instance'))
    .find(item => JSON.stringify(item.path) === JSON.stringify([key]));
  requireValue(instance, `root has no module instance ${key}`);
  const view: Record<string, Json> = {};
  for (const [kind, names] of Object.entries(record(instance.resources, 'module resources'))) {
    for (const [name, id] of Object.entries(record(names, 'module resource names'))) {
      const resource = resources.get(String(id));
      requireValue(resource, `root is missing mapped resource ${id}`);
      view[`${kind}:${name}`] = resource;
    }
  }
  for (const [name, value] of Object.entries(record(instance.outputs, 'module outputs'))) {
    const alias = /^view(Contract|External)_(.+)$/.exec(name);
    if (!alias) continue;
    const binding = record(value, 'module output'),
      reference = record(binding.value, 'module alias');
    const parts = stringField(reference.ref, 'module alias reference').split('.');
    const id = `${parts[0] === 'contracts' ? 'contract' : 'external'}:${parts[1]}`;
    const resource = resources.get(id);
    requireValue(resource && parts[2] === 'address', `root alias ${name} has no verified producer`);
    view[`${alias[1] === 'Contract' ? 'contract' : 'external'}:${alias[2]}`] = resource;
  }
  return view;
}

export async function rootDeploymentState(
  _project: string,
  _workspace: string,
  expectedHash: string,
): Promise<{ plan: Json; state: Json; journalRecords: readonly RecoveryRecord[] }> {
  stringField(expectedHash, 'root plan hash', bytes32);
  const workspace = stringField(process.env.ETHERPLAN_ROOT_WORKSPACE, 'root workspace', /^[A-Za-z0-9][A-Za-z0-9_-]*$/);
  const configFile = run('bash', [
    'deployer/bash/etherplan/etherplan_backend_config.sh',
    'deployment',
    workspace,
  ]).stdout.trim();
  if (!configFile) {
    const directory = path.join(root, 'etherplan/deployment/.etherplan', workspace, 'source/.etherplan', workspace);
    const plan = record(
      parseJson(readFileSync(path.join(directory, 'plans', `${expectedHash}.json`)), 'root plan'),
      'root plan',
    );
    const state = record(parseJson(readFileSync(path.join(directory, 'state.json')), 'root state'), 'root state');
    const journalRecords = await readLocalJournal(path.join(directory, 'journal.jsonl'));
    requireValue(
      state.moduleRoot === true && state.journalSequence === journalRecords.length,
      'root has unfinished or later journal work',
    );
    return { plan, state, journalRecords };
  }
  const config = record(parseJson(readFileSync(configFile), 'root backend'), 'root backend');
  const backend = createAwsBackend({
    tableName: stringField(config.tableName, 'tableName'),
    bucket: stringField(config.bucket, 'bucket'),
    kmsKeyId: stringField(config.kmsKeyId, 'kmsKeyId'),
  });
  const { chain } = deployEnvironment();
  const scope = deploymentScope(config.scope, { id: chain.chainId, genesisHash: chain.genesisHash as `0x${string}` });
  const [state, plan, journalRecords] = await Promise.all([
    backend.stateStore.read(scope),
    backend.planStore!.read(scope, expectedHash as `0x${string}`),
    readStoredJournal(backend.journalStore, scope),
  ]);
  const rootState = record(state?.value, 'root state');
  requireValue(
    rootState.moduleRoot === true && rootState.journalSequence === journalRecords.length,
    'root has unfinished or later journal work',
  );
  return { state: rootState, plan: record(plan, 'root plan'), journalRecords };
}

export function completedRootContracts(
  plan: Json,
  state: Json,
  project: string,
  workspace: string,
  expectedHash: string,
): Record<string, string> {
  const key = rootUnitKey(project, workspace.split('__').slice(1).join('__'));
  return Object.fromEntries(
    Object.entries(rootUnitView(plan, state, key, expectedHash))
      .filter(([id]) => id.startsWith('contract:'))
      .map(([id, resource]) => [id.slice(9), String(resource.address)]),
  );
}

export async function verifyRootUnit(args: string[]): Promise<void> {
  const [project, workspace, expectedHash, ...flags] = args;
  requireValue(
    project && workspace && expectedHash,
    'usage: verify_root_unit PROJECT WORKSPACE PLAN_HASH [--var-file FILE | --var VALUE]...',
  );
  requireValue(/^(features\/)?[a-z][a-z0-9-]*$/.test(project), 'invalid unit project');
  const varFiles: string[] = [],
    vars: string[] = [];
  for (let index = 0; index < flags.length; index += 2) {
    const value = flags[index + 1];
    requireValue(value && ['--var-file', '--var'].includes(flags[index]!), 'invalid root unit variable flags');
    (flags[index] === '--var' ? vars : varFiles).push(value);
  }
  const { plan, state, journalRecords } = await rootDeploymentState(project, workspace, expectedHash);
  const view = rootUnitView(plan, state, rootUnitKey(project, workspace.split('__').slice(1).join('__')), expectedHash);
  const file = path.join(root, 'etherplan', project, 'main.ethp');
  const spec = await loadSpec(file, { workspace, varFiles, vars });
  const storedState = validateState(state);
  const prepared = prepareResources(spec, graph(spec), await loadArtifacts(spec, file)).resources;
  const expectedIds = Object.keys(view)
    .filter(id => project !== 'portal' || id !== 'contract:portal')
    .sort();
  requireValue(
    JSON.stringify(prepared.map(resource => resource.id).sort()) === JSON.stringify(expectedIds),
    'unit source resource set differs from the complete root',
  );
  const client = createPublicClient({ transport: http(stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL')) });
  const chain = record(plan.chain, 'root chain');
  requireValue(
    (await client.getChainId()) === chain.id &&
      (await client.getBlock({ blockNumber: 0n })).hash.toLowerCase() === String(chain.genesisHash).toLowerCase(),
    'root view belongs to another chain',
  );
  const resources: Json[] = [],
    addresses: Record<string, string> = {};
  for (const resource of prepared) {
    const expected = view[resource.id];
    requireValue(
      expected && String(expected.address).toLowerCase() === resource.address.toLowerCase(),
      `${resource.id} differs from the completed root`,
    );
    if (resource.kind === 'contract' && expected.kind === 'contract')
      requireValue(resource.artifactHash === expected.artifactHash, `${resource.id} artifact differs from the root`);
    const saved = storedState.resources[String(expected.id) as ResourceId];
    requireValue(saved, 'root resource has no state');
    const verificationResource = { ...resource, id: String(expected.id) as ResourceId } as PreparedResource;
    const verification = await verifyResource(
      verificationResource,
      client,
      resource.kind === 'contract' && resource.initcode && saved.creationProof
        ? { creationProof: saved.creationProof, chain: storedState.chain, journalRecords }
        : { chain: storedState.chain, journalRecords },
    );
    requireValue(
      verification.status === 'verified',
      `${resource.id} is no longer verified; ${verification.reasons.join('; ')}`,
    );
    resources.push({ ...expected, id: resource.id, kind: resource.kind, action: 'reuse', observation: verification });
    if (resource.kind !== 'call') addresses[resource.id] = stringField(resource.address, 'resource address', address);
  }
  const directory = path.join(root, 'etherplan', project, '.etherplan', workspace);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'plan.json'),
    `${JSON.stringify({ kind: 'root-unit-view', planHash: expectedHash, rootWorkspace: process.env.ETHERPLAN_ROOT_WORKSPACE, chain, resources }, null, 2)}\n`,
  );
  writeFileSync(
    path.join(directory, 'verified-output.json'),
    `${JSON.stringify({ formatVersion: 1, chain, addresses }, null, 2)}\n`,
  );
}
