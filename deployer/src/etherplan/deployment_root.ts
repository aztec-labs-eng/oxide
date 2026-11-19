import { graph, loadArtifacts, loadSpec, prepareResources } from 'etherplan';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { parseTokenImmutables } from '../bridge/token_immutables.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import { address, bytes32, parseJson, record, requireValue, stringField } from '../lib/commands.js';

// The complete root is planned only after all required L2 tokens are locked and checked.
export async function verifyDeploymentRoot(args: string[]): Promise<void> {
  const [file, ...extra] = args;
  requireValue(file && extra.length === 0, 'usage: verify_deployment_root ROOT_DESCRIPTOR_JSON');
  const descriptor = record(parseJson(readFileSync(file), 'root descriptor'), 'root descriptor');
  const directory = stringField(descriptor.projectDirectory, 'root directory');
  const specFile = path.join(directory, 'main.ethp');
  const spec = await loadSpec(specFile, { workspace: stringField(descriptor.workspace, 'root workspace') });
  requireValue(spec.modules, 'deployment must have one module root');
  const resources = prepareResources(spec, graph(spec), await loadArtifacts(spec, specFile)).resources;
  const gates = record(descriptor.lockedTokens, 'locked tokens');
  const calls = resources.filter(resource => resource.kind === 'call' && resource.method === 'deployPortal');
  requireValue(calls.length === Object.keys(gates).length, 'root Portal calls differ from locked token evidence');
  for (const [key, value] of Object.entries(gates)) {
    const instance = spec.modules.instances.find(instance => JSON.stringify(instance.path) === JSON.stringify([key]));
    const call = calls.find(call => call.id === instance?.resources.call?.deployPortal);
    requireValue(call?.kind === 'call', `root has no Portal creator for ${key}`);
    const gate = record(value, 'token gate');
    const report = record(
      parseJson(readFileSync(stringField(gate.reportFile, 'token report')), 'token report'),
      'token report',
    );
    requireValue(
      report.locked === true && report.verifiedAt === 'checkpointed',
      'root token is not locked at a checkpoint',
    );
    const immutables = parseTokenImmutables(report.immutables);
    const token = stringField(report.address, 'token', bytes32);
    requireValue(
      String(call.args[1]).toLowerCase() === token.toLowerCase() &&
        call.after.address?.toLowerCase() === immutables.portal.toLowerCase(),
      'root Portal or token differs from locked evidence',
    );
    await verifyCheckpointedL2Token(deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL')), {
      token,
      classId: stringField(report.classId, 'classId', bytes32),
      immutables,
      chainId: stringField(gate.chainId, 'chainId', /^[1-9][0-9]*$/),
      rollup: stringField(gate.rollup, 'rollup', address),
    });
  }
}

// Resume existing signed work before considering a fresh root plan.
export async function resumeDeploymentRoot(
  directory: string,
  workspace: string,
  backendFile: string | undefined,
  destination: string,
): Promise<boolean> {
  const { createAwsBackend, deploymentScope, hashJson, readUnfinishedPlan } = await import('etherplan');
  const { createPublicClient, http } = await import('viem');
  const { readFile, writeFile, mkdir } = await import('node:fs/promises');
  let plan: Record<string, unknown> | null = null;
  if (backendFile) {
    const config = record(parseJson(await readFile(backendFile), 'root backend'), 'root backend');
    const client = createPublicClient({ transport: http(stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL')) });
    const chain = { id: await client.getChainId(), genesisHash: (await client.getBlock({ blockNumber: 0n })).hash };
    const backend = createAwsBackend({
      tableName: stringField(config.tableName, 'tableName'),
      bucket: stringField(config.bucket, 'bucket'),
      kmsKeyId: stringField(config.kmsKeyId, 'kmsKeyId'),
    });
    requireValue(backend.planStore, 'root backend must retain saved plans');
    const pending = await readUnfinishedPlan({
      ...backend,
      planStore: backend.planStore,
      scope: deploymentScope(config.scope, chain),
    });
    if (pending) plan = record(pending.plan, 'unfinished root plan');
  } else {
    try {
      plan = record(parseJson(await readFile(destination), 'saved root plan'), 'saved root plan');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (plan) {
      try {
        const state = record(
          parseJson(await readFile(path.join(directory, '.etherplan', workspace, 'state.json')), 'root state'),
          'root state',
        );
        if (state.lastPlanHash === plan.planHash) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  if (!plan) return false;
  const { planHash, ...fields } = plan;
  requireValue(planHash === hashJson(fields) && plan.modules, 'unfinished root plan has an invalid identity');
  const spec = await loadSpec(path.join(directory, 'main.ethp'), { workspace });
  requireValue(
    plan.specHash === hashJson(spec),
    'The root source changed; restore the original reviewed inputs before recovery',
  );
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
  return true;
}

export async function recoverDeploymentRoot(args: string[]): Promise<void> {
  const [directory, workspace, backend, destination, ...extra] = args;
  requireValue(
    directory && workspace && backend && destination && extra.length === 0,
    'usage: recover_deployment_root DIRECTORY WORKSPACE BACKEND_OR_DASH PLAN_JSON',
  );
  console.log(await resumeDeploymentRoot(directory, workspace, backend === '-' ? undefined : backend, destination));
}
