import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getContractAddress } from 'viem';

import {
  address,
  buildRun,
  bytes32,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { type CompiledSpec, SpecResolver, compileSpec } from './etherplan_spec.js';
import { pinVariable } from './feature_seed.js';

// Anvil's first well-known development account; it signs only on the throwaway local chain.
const anvilKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

// The runtime pins of one contract that the feature project deploys with `creation_proof_mode = "pinned_runtime"`:
// its address and runtime hash, and the address and runtime hash of each contract that its constructor creates.
export type FeaturePin = {
  address: string;
  salt: string;
  initcodeHash: string;
  codeHash: string;
  created: { getter: string; createNonce: number; address: string; codeHash: string }[];
};
export type FeaturePins = Record<string, FeaturePin>;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

// Computes the pins by deploying the project's contracts on a local chain: a fork of `forkUrl`, or an empty chain
// when it is not given. A constructor can read other contracts, so every contract deploys after the contracts it
// depends on, through the same CREATE2 factory and salt as Etherplan. A contract that already has code on the fork
// is the live deployment, and its pins are the live runtime hashes. Tests use `prepare` to set code on the local
// chain before the deployments.
export async function computeFeaturePins(
  spec: CompiledSpec,
  forkUrl?: string,
  prepare?: (rpc: string) => unknown,
  forkBlockNumber?: number,
): Promise<FeaturePins> {
  if (!spec.contracts.some(contract => contract.creationProofMode === 'pinned-runtime')) return {};
  const resolver = new SpecResolver(spec);
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn(
    'anvil',
    [
      '--port',
      String(port),
      '--silent',
      ...(forkUrl
        ? [
            '--fork-url',
            forkUrl,
            ...(forkBlockNumber === undefined ? [] : ['--fork-block-number', String(forkBlockNumber)]),
          ]
        : []),
    ],
    {
      stdio: 'ignore',
    },
  );
  const cast = (args: string[]) => run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
  try {
    let ready = false;
    for (let attempt = 0; attempt < 300 && !ready; attempt++) {
      ready = run('cast', ['chain-id', '--rpc-url', rpc], { allowFailure: true }).status === 0;
      if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
    }
    requireValue(ready, 'local Anvil chain did not start');
    await prepare?.(rpc);
    requireValue(cast(['code', spec.factory]) !== '0x', 'the local chain has no Etherplan CREATE2 factory');
    for (const id of resolver.deploymentOrder()) {
      const target = resolver.address(id);
      if (cast(['code', target]) !== '0x') continue;
      cast([
        'send',
        spec.factory,
        resolver.contract(id).salt + resolver.initcode(id).slice(2),
        '--private-key',
        anvilKey,
      ]);
      requireValue(cast(['code', target]) !== '0x', `contract:${id} did not deploy at ${target} on the local chain`);
    }
    const pins: FeaturePins = {};
    for (const contract of spec.contracts) {
      if (contract.creationProofMode !== 'pinned-runtime') continue;
      const parent = resolver.address(contract.id);
      pins[contract.id] = {
        address: parent,
        salt: contract.salt,
        initcodeHash: resolver.initcodeHash(contract.id),
        codeHash: stringField(cast(['codehash', parent]), `contract:${contract.id} code hash`, bytes32),
        created: contract.createdCode.map(({ getter, createNonce }) => {
          const child = stringField(
            cast(['call', parent, `${getter}()(address)`]),
            `${contract.id}.${getter}()`,
            address,
          );
          requireValue(
            same(child, getContractAddress({ from: parent as `0x${string}`, nonce: BigInt(createNonce) })),
            `${contract.id}.${getter}() is not the contract its constructor created with nonce ${createNonce}`,
          );
          return {
            getter,
            createNonce,
            address: child.toLowerCase(),
            codeHash: stringField(cast(['codehash', child]), `${contract.id}.${getter}() code hash`, bytes32),
          };
        }),
      };
    }
    return pins;
  } finally {
    anvil.kill('SIGKILL');
  }
}

// The Etherplan variables that carry the pins into the feature project.
export function pinVariables(pins: FeaturePins): Record<string, string> {
  return Object.fromEntries(
    Object.entries(pins).flatMap(([id, pin]) => [
      [pinVariable(id), pin.codeHash],
      ...pin.created.map(child => [pinVariable(id, child.getter), child.codeHash]),
    ]),
  );
}

// Requires the saved feature plan to deploy, or reuse, every pinned contract exactly as the pins expect, and to pin no
// other contract.
export function requireFeaturePlanMatchesPins(plan: Record<string, unknown>, pins: FeaturePins): void {
  requireValue(Array.isArray(plan.resources), 'Etherplan plan has no resource list');
  const resources = plan.resources.map(value => record(value, 'planned resource'));
  for (const resource of resources) {
    if (resource.creationProofMode !== 'pinned-runtime') continue;
    const id = String(resource.id).replace(/^contract:/, '');
    requireValue(id in pins, `feature plan pins ${String(resource.id)}, which has no computed pins`);
  }
  for (const [id, pin] of Object.entries(pins)) {
    const resource = resources.find(value => value.id === `contract:${id}`);
    requireValue(resource, `feature plan omits contract:${id}`);
    requireValue(same(resource.address, pin.address), `feature plan places contract:${id} elsewhere`);
    const created = Array.isArray(resource.createdCode)
      ? resource.createdCode.map(value => record(value, 'created code'))
      : [];
    requireValue(
      resource.creationProofMode === 'pinned-runtime' &&
        same(resource.expectedCodeHash, pin.codeHash) &&
        (resource.action !== 'deploy' ||
          (same(resource.salt, pin.salt) && same(resource.initcodeHash, pin.initcodeHash))) &&
        created.length === pin.created.length &&
        pin.created.every(
          (child, index) =>
            created[index]!.getter === child.getter &&
            created[index]!.createNonce === child.createNonce &&
            same(created[index]!.address, child.address) &&
            same(created[index]!.codeHash, child.codeHash),
        ),
      `feature plan differs from the computed pins of contract:${id}`,
    );
  }
}

// What prepare_feature_inputs wrote that the later steps read.
export type FeatureInputs = { project: string; directory: string; workspace: string; varFile: string };

export function readFeatureInputs(file: string): FeatureInputs {
  const inputs = record(parseJson(readFileSync(file), 'feature inputs'), 'feature inputs');
  const project = stringField(inputs.project, 'feature project', /^[a-z][a-z0-9-]*$/);
  return {
    project,
    directory: path.join(root, 'etherplan/features', project),
    workspace: stringField(inputs.workspace, 'feature workspace', /^[A-Za-z0-9][A-Za-z0-9_-]*$/),
    varFile: requireIgnoredOutput(stringField(inputs.varFile, 'feature variables file'), 'feature variables file'),
  };
}

function compileFeature(inputs: FeatureInputs): CompiledSpec {
  return compileSpec(inputs.directory, inputs.workspace, ['--var-file', inputs.varFile]);
}

// build_feature_l1_contracts INPUTS_JSON: builds the Solidity source of every contract the feature project deploys
// into dist/l1_contracts, where its `artifact` paths point.
export function buildFeatureL1Contracts(args: string[]): void {
  const [file, ...extra] = args;
  requireValue(file && extra.length === 0, 'usage: build_feature_l1_contracts INPUTS_JSON');
  const spec = compileFeature(readFeatureInputs(file));
  const sources = [...new Set(spec.contracts.map(contract => contract.source))];
  requireValue(sources.length > 0, 'the feature project deploys no contract');
  for (const source of sources) {
    requireValue(source && /^src\/[A-Za-z0-9_/.-]+\.sol$/.test(source), 'every feature contract needs an L1 source');
  }
  buildRun('aztec-forge', ['build', '--force', '--sizes', ...(sources as string[])], path.join(root, 'l1-contracts'));
}

// feature_pins INPUTS_JSON OUT_DIR: computes the runtime pins on a fork of ETH_RPC_URL and writes pins.json and
// pins.ethpvars. Build the feature L1 contracts first.
export async function featurePinsCommand(args: string[]): Promise<void> {
  const [file, directory, ...extra] = args;
  requireValue(file && directory && extra.length === 0, 'usage: feature_pins INPUTS_JSON OUT_DIR');
  const forkUrl = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const pins = await computeFeaturePins(compileFeature(readFeatureInputs(file)), forkUrl);
  const out = requireIgnoredOutput(directory, 'feature pins directory');
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'pins.json'), `${JSON.stringify(pins, null, 2)}\n`, { mode: 0o600 });
  const variables = Object.entries(pinVariables(pins)).map(([name, value]) => `${name} = ${JSON.stringify(value)}`);
  writeFileSync(path.join(out, 'pins.ethpvars'), variables.length ? `${variables.join('\n')}\n` : '', { mode: 0o600 });
  console.log(JSON.stringify(pins, null, 2));
}

// check_feature_plan PLAN_JSON PINS_JSON
export function checkFeaturePlan(args: string[]): void {
  const [planFile, pinsFile, ...extra] = args;
  requireValue(planFile && pinsFile && extra.length === 0, 'usage: check_feature_plan PLAN_JSON PINS_JSON');
  const plan = record(parseJson(readFileSync(planFile), 'feature plan'), 'feature plan');
  const pins = record(parseJson(readFileSync(pinsFile), 'feature pins'), 'feature pins') as FeaturePins;
  requireFeaturePlanMatchesPins(plan, pins);
  console.log(`Feature plan matches the pins of ${Object.keys(pins).join(', ') || 'no contract'}`);
}
