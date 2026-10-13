import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  cleanCommit,
  hex40,
  hex64,
  hex96,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  stringField,
} from '../lib/commands.js';
import { deployEnvironment, environmentChain, environmentName, requireL1Chain } from '../lib/environment.js';
import { bucketPattern } from '../lib/release_schema.js';
import {
  type CatalogRef,
  catalogPath,
  fetchCatalogBytes,
  fetchCatalogJson,
  parseCatalogRef,
  publishCatalogBytes,
} from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Store,
  type UnitRecord,
  type UnitSpec,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  s3Store,
} from '../lib/unit_record.js';
import {
  bridgeFactorySeedBytes,
  bridgeFactorySeedFile,
  bridgeFactorySeedSha256,
  parseBridgeFactorySeed,
  parseBridgeFactorySeedDocument,
} from './parse_bridge_factory_seed.js';
import { hostMeasurement, pcr0Hash } from './prepare_bridge_factory_inputs.js';

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

export type DeploymentProof = { blockNumber: string; transactionHash: string; blockHash: string; codeHash: string };

// A bridge factory's own fields: the TeeRegistry and the PortalFactory that every bridge of the factory uses, and the
// contracts constructed into them. The registry holds one enclave measurement, so a new enclave needs a new factory.
export type BridgeFactoryBody = {
  workspace: string;
  sourceCommit: string;
  seed: CatalogRef;
  l1ChainId: number;
  l1GenesisHash: string;
  rollupVersion: string;
  rollup: string;
  // The host release whose enclave measurement the TeeRegistry accepts.
  hostRelease: CatalogRef;
  pcr0: string;
  pcr0Hash: string;
  // The PortalFactory owner: the only account that can deploy a Portal.
  owner: string;
  teeRegistry: string;
  portalFactory: string;
  certManager: string;
  nitroValidator: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  teeRegistryDeployment: DeploymentProof;
  portalFactoryDeployment: DeploymentProof;
};

export type BridgeFactoryRecord = UnitRecord<BridgeFactoryBody>;

// Every value except the run evidence (workspace, sourceCommit) is fixed for the life of a bridge factory ID. The list
// names the body fields, so a candidate's envelope fields, such as its stage, stay out of the anchor.
const fixedFields = [
  'seed',
  'l1ChainId',
  'l1GenesisHash',
  'rollupVersion',
  'rollup',
  'hostRelease',
  'pcr0',
  'pcr0Hash',
  'owner',
  'teeRegistry',
  'portalFactory',
  'certManager',
  'nitroValidator',
  'frozenNotesRefundVerifier',
  'frozenDepositRefundVerifier',
  'unprocessedDepositRefundVerifier',
  'frozenNotesRefundVkSha256',
  'frozenDepositRefundVkSha256',
  'unprocessedDepositRefundVkSha256',
  'teeRegistryDeployment',
  'portalFactoryDeployment',
] as const satisfies readonly (keyof BridgeFactoryBody)[];

function deploymentProof(value: unknown, name: string): DeploymentProof {
  const proof = record(value, name);
  return {
    blockNumber: stringField(proof.blockNumber, `${name}.blockNumber`, /^[1-9][0-9]*$/),
    transactionHash: stringField(proof.transactionHash, `${name}.transactionHash`, bytes32),
    blockHash: stringField(proof.blockHash, `${name}.blockHash`, bytes32),
    codeHash: stringField(proof.codeHash, `${name}.codeHash`, bytes32),
  };
}

export function bridgeFactorySeedDirectory(id: string): string {
  return `deployments/seeds/bridge-factories/${id}/`;
}

export function parseBridgeFactoryBody(value: unknown, environment: string, id: string): BridgeFactoryBody {
  const r = record(value, 'bridge factory receipt');
  requireValue(Number.isSafeInteger(r.l1ChainId) && (r.l1ChainId as number) > 0, 'invalid L1 chain ID');
  const workspace = stringField(r.workspace, 'workspace', /^[a-z0-9_-]+$/);
  requireValue(workspace === `${environment}__${id}`, 'bridge factory workspace differs from its identity');
  const seed = parseCatalogRef(r.seed, environment, bridgeFactorySeedDirectory(id));
  requireValue(
    seed.path === catalogPath(environment, `${bridgeFactorySeedDirectory(id)}${seed.sha256}.json`),
    'invalid bridge factory seed path',
  );
  const hostRelease = parseCatalogRef(r.hostRelease, environment, 'deployments/host/');
  return {
    workspace,
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    seed,
    l1ChainId: r.l1ChainId as number,
    l1GenesisHash: stringField(r.l1GenesisHash, 'l1GenesisHash', bytes32),
    rollupVersion: stringField(r.rollupVersion, 'rollupVersion', decimal),
    rollup: stringField(r.rollup, 'rollup', address),
    hostRelease,
    pcr0: stringField(r.pcr0, 'pcr0', hex96),
    pcr0Hash: stringField(r.pcr0Hash, 'pcr0Hash', bytes32),
    owner: stringField(r.owner, 'owner', address),
    teeRegistry: stringField(r.teeRegistry, 'teeRegistry', address),
    portalFactory: stringField(r.portalFactory, 'portalFactory', address),
    certManager: stringField(r.certManager, 'certManager', address),
    nitroValidator: stringField(r.nitroValidator, 'nitroValidator', address),
    frozenNotesRefundVerifier: stringField(r.frozenNotesRefundVerifier, 'frozenNotesRefundVerifier', address),
    frozenDepositRefundVerifier: stringField(r.frozenDepositRefundVerifier, 'frozenDepositRefundVerifier', address),
    unprocessedDepositRefundVerifier: stringField(
      r.unprocessedDepositRefundVerifier,
      'unprocessedDepositRefundVerifier',
      address,
    ),
    frozenNotesRefundVkSha256: stringField(r.frozenNotesRefundVkSha256, 'frozenNotesRefundVkSha256', hex64),
    frozenDepositRefundVkSha256: stringField(r.frozenDepositRefundVkSha256, 'frozenDepositRefundVkSha256', hex64),
    unprocessedDepositRefundVkSha256: stringField(
      r.unprocessedDepositRefundVkSha256,
      'unprocessedDepositRefundVkSha256',
      hex64,
    ),
    teeRegistryDeployment: deploymentProof(r.teeRegistryDeployment, 'teeRegistryDeployment'),
    portalFactoryDeployment: deploymentProof(r.portalFactoryDeployment, 'portalFactoryDeployment'),
  };
}

export const bridgeFactoryUnit: UnitSpec<BridgeFactoryBody> = {
  kind: 'bridgeFactory',
  stages: ['verified'],
  anchoredBy: [],
  fixed: body => Object.fromEntries(fixedFields.map(field => [field, body[field]])),
  facts: body => bridgeFactoryUnit.fixed(body),
  parseBody: (r, { id, environment }) => {
    requireL1Chain(
      environmentChain(environment),
      r,
      'bridge factory receipt was deployed on another chain than its environment',
    );
    return parseBridgeFactoryBody(r, environment, id);
  },
};

export function readBridgeFactory(store: Store, ref: unknown): BridgeFactoryRecord {
  return readRecord(store, bridgeFactoryUnit, ref);
}

export function readCurrentBridgeFactory(store: Store, id: string) {
  return readCurrent(store, bridgeFactoryUnit, id);
}

// The facts file one bridge factory run writes (deploy_bridge_factory.sh): the body, its ID and environment.
export type BridgeFactoryFacts = BridgeFactoryBody & { stage: 'verified'; environment: string; bridgeFactoryId: string };

export function parseBridgeFactoryFacts(value: unknown): BridgeFactoryFacts {
  const r = record(value, 'bridge factory receipt');
  requireValue(r.stage === 'verified', 'not a bridge factory receipt');
  const environment = stringField(r.environment, 'environment', environmentName);
  const bridgeFactoryId = parseUnitId('bridgeFactory', r.bridgeFactoryId, 'bridgeFactoryId');
  return {
    ...parseBridgeFactoryBody(r, environment, bridgeFactoryId),
    stage: 'verified',
    environment,
    bridgeFactoryId,
  };
}

// publish_bridge_factory_seed BRIDGE_FACTORY_ID BUCKET SHA256: publishes the deployment inputs of the checked-in seed.
export function publishBridgeFactorySeed(args: string[]): void {
  const [id, bucket, expectedHash, ...extra] = args;
  requireValue(
    id && bucket && expectedHash && extra.length === 0,
    'usage: publish_bridge_factory_seed BRIDGE_FACTORY_ID BUCKET SHA256',
  );
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const environment = deployEnvironment().name;
  const document = parseBridgeFactorySeedDocument(
    parseJson(readFileSync(bridgeFactorySeedFile(environment, id)), 'bridge factory seed'),
  );
  requireValue(
    bridgeFactorySeedSha256(document) === expectedHash,
    'deployment seed changed since bridge factory preparation',
  );
  const ref = publishCatalogBytes(
    bucket,
    catalogPath(environment, bridgeFactorySeedDirectory(id).replace(/\/$/, '')),
    bridgeFactorySeedBytes(document),
    digest => `${digest}.json`,
  );
  console.log(JSON.stringify(ref, null, 2));
}

// publish_bridge_factory FACTS_JSON RELEASES_BUCKET: publishes the bridge factory's only revision. Every value of a
// bridge factory is fixed, so a rerun that verifies the same contracts publishes nothing and prints the current
// reference.
export function publishBridgeFactory(args: string[]): void {
  const [file, bucket, ...extra] = args;
  requireValue(file && bucket && extra.length === 0, 'usage: publish_bridge_factory FACTS_JSON RELEASES_BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const env = deployEnvironment();
  const environment = env.name;
  const sourceCommit = cleanCommit();
  const raw = record(
    parseJson(readFileSync(requireIgnoredOutput(file, 'bridge factory receipt output')), 'bridge factory receipt'),
    'bridge factory receipt',
  );
  const facts = parseBridgeFactoryFacts(raw);
  requireValue(facts.environment === environment, 'bridge factory receipt environment differs from TARGET_ENVIRONMENT');
  requireValue(facts.sourceCommit === sourceCommit, 'bridge factory receipt source commit differs from clean HEAD');
  requireL1Chain(env.chain, raw, 'bridge factory receipt chain differs from the environment chain');
  const remoteSeed = fetchCatalogBytes(bucket, facts.seed);
  const checkedIn = parseBridgeFactorySeedDocument(
    parseJson(readFileSync(bridgeFactorySeedFile(environment, facts.bridgeFactoryId)), 'bridge factory seed'),
  );
  requireValue(
    remoteSeed.equals(bridgeFactorySeedBytes(checkedIn)),
    'remote deployment seed differs from checked-in deployment',
  );
  const seed = parseBridgeFactorySeed(parseJson(remoteSeed, 'bridge factory seed'));
  requireValue(facts.rollupVersion === seed.rollupVersion, 'bridge factory receipt rollup version differs from its seed');
  // The TeeRegistry accepts the PCR0 of the seed's host release, so the receipt must name that release.
  const host = hostMeasurement(bucket, environment, seed.hostRelease);
  requireValue(
    host.ref.path === facts.hostRelease.path && host.ref.sha256 === facts.hostRelease.sha256,
    'bridge factory receipt names another host release than its seed',
  );
  requireValue(facts.pcr0.toLowerCase() === host.pcr0, 'bridge factory PCR0 differs from its host release');
  requireValue(facts.pcr0Hash.toLowerCase() === pcr0Hash(facts.pcr0), 'bridge factory PCR0 hash differs from its PCR0');
  const { stage: _stage, environment: _environment, bridgeFactoryId, ...body } = facts;
  const { ref } = publishRevision(s3Store(bucket, environment), bridgeFactoryUnit, bridgeFactoryId, {
    ...body,
    stage: 'verified',
    requires: {},
  });
  console.log(JSON.stringify(ref, null, 2));
}

// bridge_factory_current BUCKET BRIDGE_FACTORY_ID OUT_DIR: writes the factory's current revision as
// current-bridge-factory-ref.json and current-bridge-factory.json, or neither before its first.
export function writeBridgeFactoryCurrent(args: string[]): void {
  const [bucket, id, directory, ...extra] = args;
  requireValue(
    bucket && id && directory && extra.length === 0,
    'usage: bridge_factory_current BUCKET BRIDGE_FACTORY_ID OUT_DIR',
  );
  const environment = deployEnvironment().name;
  parseUnitId('bridgeFactory', id);
  const refFile = requireIgnoredOutput(path.join(directory, 'current-bridge-factory-ref.json'), 'bridge factory output');
  const recordFile = requireIgnoredOutput(path.join(directory, 'current-bridge-factory.json'), 'bridge factory output');
  rmSync(refFile, { force: true });
  rmSync(recordFile, { force: true });
  const current = readCurrentBridgeFactory(s3Store(bucket, environment), id);
  if (!current) {
    console.log(`${id} has no bridge factory revision yet`);
    return;
  }
  mkdirSync(path.dirname(refFile), { recursive: true });
  writeFileSync(refFile, `${JSON.stringify(current.ref, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(recordFile, `${JSON.stringify(fetchCatalogJson(bucket, current.ref), null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(current.ref, null, 2));
}

// fetch_bridge_factory REF_JSON OUTPUT_JSON RELEASES_BUCKET: downloads one checked bridge factory revision.
export function fetchBridgeFactory(args: string[]): void {
  const [referenceFile, outputFile, bucket, ...extra] = args;
  requireValue(
    referenceFile && outputFile && bucket && extra.length === 0,
    'usage: fetch_bridge_factory REF_JSON OUTPUT_JSON RELEASES_BUCKET',
  );
  const environment = deployEnvironment().name;
  const { ref } = parseRevisionRef(
    parseJson(readFileSync(referenceFile), 'bridge factory reference'),
    environment,
    'bridgeFactory',
  );
  readBridgeFactory(s3Store(bucket, environment), ref);
  const destination = requireIgnoredOutput(outputFile, 'bridge factory output');
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, fetchCatalogBytes(bucket, ref), { flag: 'wx', mode: 0o600 });
}

const verifierResources = [
  'contract:frozenNotesRelations',
  'contract:frozenNotesVerifier',
  'contract:frozenDepositRelations',
  'contract:frozenDepositVerifier',
  'contract:unprocessedDepositRelations',
  'contract:unprocessedDepositVerifier',
];
const factoryResources = ['external:registry', 'contract:teeRegistry', 'contract:portalFactory', ...verifierResources];
// A seed can pin an existing CertManager and NitroValidator in place of the factory's own.
const deployedTeeResources = ['contract:certManager', 'contract:nitroValidator'];
const pinnedTeeResources = ['external:teeCertManager', 'external:teeNitroValidator'];

// check_bridge_factory_plan PLAN_JSON CURRENT_RECORD_JSON: run between plan and apply once a bridge factory has a
// revision. Every value of a factory is fixed, so the plan must reuse every resource at the recorded addresses.
export function checkBridgeFactoryPlan(args: string[]): void {
  const [planFile, recordFile, ...extra] = args;
  requireValue(
    planFile && recordFile && extra.length === 0,
    'usage: check_bridge_factory_plan PLAN_JSON CURRENT_RECORD_JSON',
  );
  const current = record(parseJson(readFileSync(recordFile), 'bridge factory record'), 'bridge factory record');
  const plan = record(parseJson(readFileSync(planFile), 'bridge factory plan'), 'bridge factory plan');
  requireValue(Array.isArray(plan.resources), 'bridge factory plan has no resources');
  const resources = new Map(
    plan.resources.map(value => {
      const resource = record(value, 'bridge factory plan resource');
      return [stringField(resource.id, 'bridge factory plan resource ID'), resource];
    }),
  );
  const pinnedTee = pinnedTeeResources.some(id => resources.has(id));
  const fixedResources = [...factoryResources, ...(pinnedTee ? pinnedTeeResources : deployedTeeResources)];
  for (const [id, resource] of resources) {
    requireValue(fixedResources.includes(id), `unknown bridge factory resource ${id}`);
    requireValue(
      resource.action === 'reuse',
      `${id} would ${String(resource.action)}; every bridge factory value is fixed, so a change needs a new ` +
        'bridge factory ID',
    );
  }
  for (const id of fixedResources) requireValue(resources.has(id), `bridge factory plan has no ${id}`);
  for (const [id, field] of [
    ['contract:teeRegistry', 'teeRegistry'],
    ['contract:portalFactory', 'portalFactory'],
  ] as const) {
    requireValue(
      String(resources.get(id)!.address).toLowerCase() === String(current[field]).toLowerCase(),
      `bridge factory plan reuses another ${field} than the current revision`,
    );
  }
  console.log(`Bridge factory plan keeps ${String(current.portalFactory)}`);
}
