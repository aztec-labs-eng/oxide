import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { type DeploymentProof, bridgeUnit } from '../bridge/bridge_receipt.js';
import {
  address,
  bytes32,
  cleanCommit,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { deployEnvironment, environmentChain, requireL1Chain } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import { type CatalogRef } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  requireAnchor,
  readRecord,
  requireDependency,
  s3Store,
} from '../lib/unit_record.js';
import { type FeatureSeed, parseFeatureSeed, readFeatureSeedFile, withFeatureBridges } from './feature_seed.js';
import { readFeatureInputs } from './feature_pins.js';

// A contract the feature deployed: its address, runtime hash and creation transaction, and the contracts that its
// constructor created, by getter.
export type FeatureContract = {
  address: string;
  codeHash: string;
  deployment: DeploymentProof;
  created: { getter: string; address: string; codeHash: string }[];
};

export type FeatureBody = {
  workspace: string;
  sourceCommit: string;
  project: string;
  l1ChainId: number;
  l1GenesisHash: string;
  rollupVersion: string;
  rollup: string;
  // The checked-in seed this revision deployed.
  seed: FeatureSeed;
  contracts: Record<string, FeatureContract>;
};
export type FeatureRecord = UnitRecord<FeatureBody>;

// The requires role of the bridge a feature binds as `role`.
export function featureBridgeRole(role: string): string {
  return `bridge:${role}`;
}

function featureBridgeRoles(requires: Requires): string[] {
  return Object.keys(requires)
    .filter(role => role.startsWith('bridge:'))
    .sort();
}

function deploymentProof(value: unknown, name: string): DeploymentProof {
  const proof = record(value, name);
  return {
    blockNumber: stringField(proof.blockNumber, `${name}.blockNumber`, /^[1-9][0-9]*$/),
    transactionHash: stringField(proof.transactionHash, `${name}.transactionHash`, bytes32),
    blockHash: stringField(proof.blockHash, `${name}.blockHash`, bytes32),
    codeHash: stringField(proof.codeHash, `${name}.codeHash`, bytes32),
  };
}

function parseContracts(value: unknown): Record<string, FeatureContract> {
  return Object.fromEntries(
    Object.entries(record(value, 'feature contracts'))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, item]) => {
        const contract = record(item, `feature contract ${id}`);
        requireValue(Array.isArray(contract.created), `feature contract ${id} created must be a list`);
        const codeHash = stringField(contract.codeHash, `feature contract ${id} code hash`, bytes32);
        const deployment = deploymentProof(contract.deployment, `feature contract ${id} deployment`);
        requireValue(
          codeHash.toLowerCase() === deployment.codeHash.toLowerCase(),
          `feature contract ${id} code hash differs from its proof`,
        );
        return [
          id,
          {
            address: stringField(contract.address, `feature contract ${id} address`, address),
            codeHash,
            deployment,
            created: contract.created.map((child, index) => {
              const entry = record(child, `feature contract ${id} created[${index}]`);
              return {
                getter: stringField(entry.getter, `feature contract ${id} created[${index}] getter`),
                address: stringField(entry.address, `feature contract ${id} created[${index}] address`, address),
                codeHash: stringField(entry.codeHash, `feature contract ${id} created[${index}] code hash`, bytes32),
              };
            }),
          },
        ];
      }),
  );
}

// A feature ID stays on its project, its L2 and the bridges it binds; a revision may redeploy its contracts or change
// its other variables.
export const featureUnit: UnitSpec<FeatureBody> = {
  kind: 'feature',
  stages: ['verified'],
  anchoredBy: featureBridgeRoles,
  fixed: body => ({
    project: body.project,
    l1ChainId: body.l1ChainId,
    l1GenesisHash: body.l1GenesisHash,
    rollupVersion: body.rollupVersion,
    rollup: body.rollup,
  }),
  facts: body => ({ seed: body.seed, contracts: body.contracts }),
  parseBody: (r, { id, environment, requires }) => {
    requireL1Chain(environmentChain(environment), r, 'feature was deployed on another chain than its environment');
    const seed = parseFeatureSeed(r.seed);
    const project = stringField(r.project, 'feature project');
    requireValue(project === seed.project, 'feature project differs from its seed');
    requireValue(r.rollupVersion === seed.rollupVersion, 'feature rollup version differs from its seed');
    const roles = featureBridgeRoles(requires);
    requireValue(
      JSON.stringify(roles) === JSON.stringify(Object.keys(seed.bridges).map(featureBridgeRole).sort()) &&
        Object.keys(requires).length === roles.length,
      'feature requires exactly the bridges its seed binds',
    );
    for (const [role, bridgeId] of Object.entries(seed.bridges)) {
      const upstream = requireDependency(requires, featureBridgeRole(role), 'bridge', 'identity');
      requireValue(upstream.id === bridgeId, `feature binds ${upstream.id} as ${role}, not the seed's ${bridgeId}`);
    }
    const workspace = stringField(r.workspace, 'feature workspace', /^[a-z0-9_-]+$/);
    requireValue(workspace === `${environment}__${id}`, 'feature workspace differs from feature identity');
    return {
      workspace,
      sourceCommit: stringField(r.sourceCommit, 'feature source commit', /^[0-9a-f]{40}$/),
      project,
      l1ChainId: r.l1ChainId as number,
      l1GenesisHash: stringField(r.l1GenesisHash, 'feature L1 genesis hash', bytes32),
      rollupVersion: seed.rollupVersion,
      rollup: stringField(r.rollup, 'feature rollup', address),
      seed,
      contracts: parseContracts(r.contracts),
    };
  },
};

// The values that a feature ID keeps for life, with the bridges it binds.
export type FeatureAnchor = Pick<FeatureBody, 'project' | 'l1ChainId' | 'l1GenesisHash' | 'rollupVersion' | 'rollup'>;

// Fails unless a revision with these fixed values and bridges can follow the current revision of `featureId`.
// prepare_feature_inputs checks this before anything deploys; publishRevision checks it again.
export function requireFeatureAnchor(store: Store, featureId: string, anchor: FeatureAnchor, requires: Requires): void {
  requireAnchor(featureUnit, readCurrent(store, featureUnit, featureId), anchor as FeatureBody, requires);
}

export function readFeature(store: Store, ref: unknown): FeatureRecord {
  return readRecord(store, featureUnit, ref);
}

// The contracts of a verified plan: every resource must be reused and verified, and each contract must carry its
// creation proof.
export function verifiedContracts(
  plan: Record<string, unknown>,
  addresses: Record<string, unknown>,
): Record<string, FeatureContract> {
  requireValue(Array.isArray(plan.resources), 'feature plan has no resources');
  const resources = plan.resources.map(value => record(value, 'feature plan resource'));
  for (const resource of resources) {
    requireValue(resource.action === 'reuse', `${String(resource.id)} was not reused by the repeat plan`);
  }
  const contracts: Record<string, FeatureContract> = {};
  for (const resource of resources) {
    const id = String(resource.id);
    if (!id.startsWith('contract:')) continue;
    const name = id.slice('contract:'.length);
    const observation = record(resource.observation, `${id} observation`);
    requireValue(observation.status === 'verified', `${id} is not verified`);
    const proof = record(observation.creationProof, `${id} creation proof`);
    const at = stringField(addresses[id], `${id} address`, address);
    requireValue(
      String(proof.address).toLowerCase() === at.toLowerCase() &&
        String(resource.address).toLowerCase() === at.toLowerCase(),
      `${id} creation proof differs from its recorded address`,
    );
    const created = Array.isArray(proof.createdCode)
      ? proof.createdCode.map(value => record(value, `${id} created code`))
      : [];
    contracts[name] = {
      address: at,
      codeHash: stringField(proof.codeHash, `${id} code hash`, bytes32),
      deployment: deploymentProof(proof, `${id} creation proof`),
      created: created.map(child => ({
        getter: stringField(child.getter, `${id} created getter`),
        address: stringField(child.address, `${id} created address`, address),
        codeHash: stringField(child.codeHash, `${id} created code hash`, bytes32),
      })),
    };
  }
  requireValue(Object.keys(contracts).length > 0, 'the feature deployed no contract');
  return contracts;
}

// publish_feature BUCKET FEATURE_ID INPUTS_JSON: publishes the feature's next revision from Etherplan's recorded
// addresses and the verified repeat plan. A rerun that verifies the same contracts publishes nothing.
export function publishFeature(args: string[]): void {
  const [bucket, idArg, inputsFile, ...extra] = args;
  requireValue(
    bucket && idArg && inputsFile && extra.length === 0,
    'usage: publish_feature BUCKET FEATURE_ID INPUTS_JSON',
  );
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const featureId = parseUnitId('feature', idArg);
  const { name: environment, chain } = deployEnvironment();
  const sourceCommit = cleanCommit();
  const inputs = readFeatureInputs(requireIgnoredOutput(inputsFile, 'feature inputs'));
  requireValue(
    inputs.workspace === `${environment}__${featureId}`,
    'feature workspace differs from environment and ID',
  );
  const raw = record(parseJson(readFileSync(inputsFile), 'feature inputs'), 'feature inputs');
  const bridges = record(raw.bridges, 'feature input bridges');
  // The seed file with the bridges that prepare_feature_inputs bound: each role's key names that role's bridge.
  const file = readFeatureSeedFile(environment, featureId);
  const prepared = Object.fromEntries(
    Object.entries(file.bridges).map(([role, key]) => [key, record(bridges[role], `feature input bridge ${role}`).id]),
  );
  const seed = withFeatureBridges(file, prepared as Record<string, string>);
  requireValue(seed.project === inputs.project, 'feature project differs from its seed file');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const backend = run('bash', [
    path.join(root, 'deployer/bash/etherplan/etherplan_backend_config.sh'),
    `features/${inputs.project}`,
    inputs.workspace,
  ]).stdout.trim();
  const etherplan = path.join(root, 'node_modules/etherplan/dist/cli.js');
  const output = record(
    parseJson(
      run(
        process.execPath,
        [etherplan, 'output', '--workspace', inputs.workspace, ...(backend ? ['--backend', backend] : [])],
        {
          cwd: inputs.directory,
        },
      ).stdout,
      'feature output',
    ),
    'feature output',
  );
  const state = record(output.chain, 'feature chain');
  requireValue(
    Number(state.id) === chain.chainId && String(state.genesisHash).toLowerCase() === chain.genesisHash.toLowerCase(),
    'feature Etherplan state belongs to another chain',
  );
  const plan = record(
    parseJson(
      readFileSync(path.join(inputs.directory, `.etherplan/${inputs.workspace}/plan.json`)),
      'verified feature plan',
    ),
    'verified feature plan',
  );
  const contracts = verifiedContracts(plan, record(output.addresses, 'feature addresses'));
  for (const [id, contract] of Object.entries(contracts)) {
    const live = run('cast', ['codehash', contract.address, '--rpc-url', rpc]).stdout.trim();
    requireValue(
      live.toLowerCase() === contract.codeHash.toLowerCase(),
      `contract:${id} code differs from its creation proof`,
    );
  }
  const store = s3Store(bucket, environment);
  const requires: Requires = {};
  for (const [role, bridgeId] of Object.entries(seed.bridges)) {
    const prepared = record(bridges[role], `feature input bridge ${role}`);
    requireValue(prepared.id === bridgeId, `feature inputs bind another bridge as ${role}`);
    const { ref } = parseRevisionRef(prepared.ref, environment, 'bridge');
    const bridge = readRecord(store, bridgeUnit, ref);
    requires[featureBridgeRole(role)] = dependency('identity', ref, bridge);
  }
  const { ref } = publishRevision(store, featureUnit, featureId, {
    stage: 'verified',
    requires,
    workspace: inputs.workspace,
    sourceCommit,
    project: seed.project,
    l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash,
    rollupVersion: seed.rollupVersion,
    rollup: stringField(raw.rollup, 'feature rollup', address),
    seed,
    contracts,
  });
  console.log(JSON.stringify(ref, null, 2));
}

// current_feature_refs BUCKET ENVIRONMENT OUTPUT_JSON FEATURE_ID...: writes the current revision of each feature,
// keyed by feature ID. A run deploys the features one at a time, so it reads the references back from the catalog.
export function currentFeatureRefs(args: string[]): void {
  const [bucket, environment, out, ...ids] = args;
  requireValue(
    bucket && environment && out && ids.length > 0,
    'usage: current_feature_refs BUCKET ENVIRONMENT OUTPUT_JSON FEATURE_ID...',
  );
  const store = s3Store(bucket, environment);
  const refs: Record<string, CatalogRef> = {};
  for (const value of ids) {
    const id = parseUnitId('feature', value);
    requireValue(!(id in refs), `feature ${id} is named twice`);
    const current = readCurrent(store, featureUnit, id);
    requireValue(current, `feature ${id} has no revision`);
    refs[id] = current.ref;
  }
  writeFileSync(requireIgnoredOutput(out, 'feature references'), `${JSON.stringify(refs, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(refs, null, 2));
}
