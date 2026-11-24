import { appendFileSync } from 'node:fs';

import { bridgeUnit } from '../bridge/bridge_receipt.js';
import { address, bytes32, record, requireValue, run, stringField } from '../lib/commands.js';
import { environmentChain, requireL1Chain } from '../lib/environment.js';
import { type CatalogRef } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Candidate,
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  canonicalSha256,
  dependency,
  publishRevision,
  readCurrent,
  readRecord,
  requireAnchor,
  requireDependency,
  s3Store,
  unchangedRevision,
} from '../lib/unit_record.js';
import {
  type DeploymentProof,
  type OwnerCalls,
  type UnitResult,
  deploymentProof,
  liveDeploymentProof,
  parseOwnerCalls,
  settledOwnerCalls,
  unitResource,
} from '../lib/unit_result.js';
import { type FeatureSeed, parseFeatureSeed, readFeatureSeedFile, withFeatureBridges } from './feature_seed.js';

// A contract the feature deployed: its address, runtime hash and creation transaction, and the contracts that its
// constructor created, by getter.
export type FeatureContract = {
  address: string;
  codeHash: string;
  deployment: DeploymentProof;
  created: { getter: string; address: string; codeHash: string }[];
};

export type FeatureBody = {
  ownerCalls?: OwnerCalls;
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
    requireValue(
      workspace === environment || workspace === `${environment}__${id}`,
      'feature workspace differs from feature identity',
    );
    return {
      workspace,
      sourceCommit: stringField(r.sourceCommit, 'feature source commit', /^[0-9a-f]{40}$/),
      ...(r.ownerCalls === undefined ? {} : { ownerCalls: parseOwnerCalls(r.ownerCalls) }),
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

// The contracts of a feature module in the completed root. Each contract must carry the creation proof that Etherplan
// recorded for it, at its recorded address.
export function verifiedContracts(unit: UnitResult): Record<string, FeatureContract> {
  const contracts: Record<string, FeatureContract> = {};
  for (const [name, resource] of Object.entries(unit.contract ?? {})) {
    const id = `contract:${name}`;
    const proof = record(resource.creationProof, `${id} creation proof`);
    const at = stringField(resource.address, `${id} address`, address);
    requireValue(
      String(proof.address).toLowerCase() === at.toLowerCase(),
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

// Publishes one feature of the completed root. `evidence` is the feature's evidence of prepare_root_inputs, `bridges`
// has the bridge revisions that this run published, by bridge key, and `unit` is the result of the feature's module.
// A rerun that verifies the same contracts publishes nothing.
export function publishFeature(input: {
  bucket: string;
  environment: string;
  sourceCommit: string;
  evidence: Record<string, unknown>;
  rollup: string;
  bridges: Record<string, CatalogRef>;
  unit: UnitResult;
}): CatalogRef {
  const { bucket, environment, evidence, unit } = input;
  const featureId = parseUnitId('feature', evidence.id);
  const chain = environmentChain(environment);
  const store = s3Store(bucket, environment);
  // The seed file binds a bridge key as each role. The revision of that key, which this run published, is the bridge.
  const file = readFeatureSeedFile(environment, featureId);
  const requires: Requires = {};
  const ids: Record<string, string> = {};
  for (const [role, key] of Object.entries(file.bridges)) {
    const ref = input.bridges[key];
    requireValue(ref, `feature ${featureId} binds bridge key ${key}, which this deployment did not publish`);
    const bridge = readRecord(store, bridgeUnit, ref);
    ids[key] = bridge.id;
    requires[featureBridgeRole(role)] = dependency('identity', ref, bridge);
  }
  const seed = withFeatureBridges(file, ids);
  requireValue(
    canonicalSha256(seed) === canonicalSha256(parseFeatureSeed(evidence.seed)),
    'feature seed changed since preparation',
  );
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  if (seed.project === 'migration') {
    const subsidy = unitResource(unit, 'call', 'setConfig').address;
    const token = run('cast', ['call', subsidy, 'TOKEN()(address)', '--rpc-url', rpc]).stdout.trim();
    const balance = run('cast', ['call', token, 'balanceOf(address)(uint256)', subsidy, '--rpc-url', rpc])
      .stdout.trim()
      .split(/\s+/)[0];
    if (balance === '0') {
      const warning = `WARNING: migration subsidy ${subsidy} holds no payout token ${token}. Fund it manually.`;
      console.warn(warning);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `> ${warning}\n`);
    }
  }
  const candidate: Candidate<FeatureBody> = {
    stage: 'verified',
    requires,
    workspace: environment,
    sourceCommit: input.sourceCommit,
    ownerCalls: settledOwnerCalls(
      unit,
      rpc,
      seed.project === 'migration' ? String(record(evidence.configure, 'migration configuration').owner) : '',
    ),
    project: seed.project,
    l1ChainId: chain.chainId,
    l1GenesisHash: chain.genesisHash,
    rollupVersion: seed.rollupVersion,
    rollup: stringField(input.rollup, 'feature rollup', address),
    seed,
    contracts: verifiedContracts(unit),
  };
  // A feature that would publish nothing keeps the proofs of its current revision. The proofs of a new revision are
  // read again on the chain first.
  const unchanged = unchangedRevision(store, featureUnit, featureId, candidate);
  if (unchanged) return unchanged;
  for (const [name, resource] of Object.entries(unit.contract ?? {}))
    liveDeploymentProof(rpc, resource, `contract:${name}`);
  return publishRevision(store, featureUnit, featureId, candidate).ref;
}
