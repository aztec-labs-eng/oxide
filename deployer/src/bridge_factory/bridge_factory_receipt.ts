import type { StateResource } from 'etherplan';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { receiptWorkspaceMatches } from '../deployment/root_workspace.js';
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
import { bucketPattern, pcr0Hash } from '../lib/release_schema.js';
import {
  type CatalogRef,
  catalogBytesRef,
  catalogPath,
  fetchCatalogBytes,
  parseCatalogRef,
  publishCatalogBytes,
} from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Candidate,
  type Store,
  type UnitRecord,
  type UnitSpec,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  s3Store,
  unchangedRevision,
} from '../lib/unit_record.js';
import { type DeploymentProof, type UnitResult, deploymentProof, unitResource } from '../lib/unit_result.js';
import {
  bridgeFactorySeedBytes,
  bridgeFactorySeedSha256,
  parseBridgeFactorySeed,
  readBridgeFactorySeedDocument,
} from './parse_bridge_factory_seed.js';
import { hostMeasurement } from './prepare_bridge_factory_inputs.js';
import { type VerificationDeployment, parseVerificationDeployment, requireVerificationGrowth } from './verification.js';

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

// A bridge factory's own fields: the TeeRegistry and the PortalFactory that every bridge of the factory uses, and the
// contracts constructed into them. The registry holds one enclave measurement, so a new enclave needs a new factory.
export type BridgeFactoryBody = {
  workspace: string;
  deploymentId?: string;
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
  frozenDepositsRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositsRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  teeRegistryDeployment: DeploymentProof;
  portalFactoryDeployment: DeploymentProof;
  // The L2 contracts of a bridge factory whose seed has `verification`: the DepositAuth and the ZkPassportCredentials
  // contract of each provider, each with the class, the salt and the initialization hash that give its address, and
  // the policies and the tiers. Each Portal of the factory names the DepositAuth, unless its bridge seed sets
  // `"depositAuth": "none"`. The owner and the DepositAuth are fixed. A later revision can add providers, policies and
  // tiers, and keeps the earlier ones.
  verification?: VerificationDeployment;
};

export type BridgeFactoryRecord = UnitRecord<BridgeFactoryBody>;

// Every value except the run evidence (workspace, deploymentId, sourceCommit) and the lists of the L2 contracts is
// fixed for the life of a bridge factory ID. The list names the body fields, so a candidate's envelope fields, such as
// its stage, stay out of the anchor.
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
  'frozenDepositsRefundVerifier',
  'unprocessedDepositRefundVerifier',
  'frozenNotesRefundVkSha256',
  'frozenDepositsRefundVkSha256',
  'unprocessedDepositRefundVkSha256',
  'teeRegistryDeployment',
  'portalFactoryDeployment',
] as const satisfies readonly (keyof BridgeFactoryBody)[];

export function bridgeFactorySeedDirectory(id: string): string {
  return `deployments/seeds/bridge-factories/${id}/`;
}

export function parseBridgeFactoryBody(value: unknown, environment: string, id: string): BridgeFactoryBody {
  const r = record(value, 'bridge factory receipt');
  requireValue(Number.isSafeInteger(r.l1ChainId) && (r.l1ChainId as number) > 0, 'invalid L1 chain ID');
  const workspace = stringField(r.workspace, 'workspace', /^[a-z0-9_-]+$/);
  const deploymentId = r.deploymentId === undefined ? undefined : parseUnitId('entry', r.deploymentId, 'deploymentId');
  requireValue(
    receiptWorkspaceMatches(workspace, environment, id, deploymentId),
    'bridge factory workspace differs from its identity',
  );
  const seed = parseCatalogRef(r.seed, environment, bridgeFactorySeedDirectory(id));
  requireValue(
    seed.path === catalogPath(environment, `${bridgeFactorySeedDirectory(id)}${seed.sha256}.json`),
    'invalid bridge factory seed path',
  );
  const hostRelease = parseCatalogRef(r.hostRelease, environment, 'deployments/host/');
  return {
    workspace,
    ...(deploymentId === undefined ? {} : { deploymentId }),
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
    frozenDepositsRefundVerifier: stringField(r.frozenDepositsRefundVerifier, 'frozenDepositsRefundVerifier', address),
    unprocessedDepositRefundVerifier: stringField(
      r.unprocessedDepositRefundVerifier,
      'unprocessedDepositRefundVerifier',
      address,
    ),
    frozenNotesRefundVkSha256: stringField(r.frozenNotesRefundVkSha256, 'frozenNotesRefundVkSha256', hex64),
    frozenDepositsRefundVkSha256: stringField(r.frozenDepositsRefundVkSha256, 'frozenDepositsRefundVkSha256', hex64),
    unprocessedDepositRefundVkSha256: stringField(
      r.unprocessedDepositRefundVkSha256,
      'unprocessedDepositRefundVkSha256',
      hex64,
    ),
    teeRegistryDeployment: deploymentProof(r.teeRegistryDeployment, 'teeRegistryDeployment'),
    portalFactoryDeployment: deploymentProof(r.portalFactoryDeployment, 'portalFactoryDeployment'),
    ...(r.verification === undefined ? {} : { verification: parseVerificationDeployment(r.verification) }),
  };
}

export const bridgeFactoryUnit: UnitSpec<BridgeFactoryBody> = {
  kind: 'bridgeFactory',
  stages: ['verified'],
  anchoredBy: [],
  // The owner and the DepositAuth of the L2 contracts are fixed: each Portal of the factory names the DepositAuth.
  fixed: body => ({
    ...Object.fromEntries(fixedFields.map(field => [field, body[field]])),
    verification: body.verification && { owner: body.verification.owner, depositAuth: body.verification.depositAuth },
  }),
  // A new provider, policy or tier publishes a revision.
  facts: body => ({ ...bridgeFactoryUnit.fixed(body), verification: body.verification }),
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

// The verified bridge factory facts consumed by the publisher: the body, its ID and environment.
export type BridgeFactoryFacts = BridgeFactoryBody & {
  stage: 'verified';
  environment: string;
  bridgeFactoryId: string;
};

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

// Publishes the deployment inputs of the checked-in seed, which must be the seed that the root inputs were made from.
export function publishBridgeFactorySeed(id: string, bucket: string, expectedHash: string): CatalogRef {
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const { prefix, bytes } = bridgeFactorySeedObject(id, expectedHash);
  return publishCatalogBytes(bucket, prefix, bytes, seedName);
}

// The reference that publishBridgeFactorySeed gives. This makes no request.
export function bridgeFactorySeedRef(id: string, expectedHash: string): CatalogRef {
  const { prefix, bytes } = bridgeFactorySeedObject(id, expectedHash);
  return catalogBytesRef(prefix, bytes, seedName);
}

const seedName = (digest: string) => `${digest}.json`;

function bridgeFactorySeedObject(id: string, expectedHash: string) {
  const environment = deployEnvironment().name;
  const document = readBridgeFactorySeedDocument(environment, id);
  requireValue(
    bridgeFactorySeedSha256(document) === expectedHash,
    'deployment seed changed since bridge factory preparation',
  );
  return {
    prefix: catalogPath(environment, bridgeFactorySeedDirectory(id).replace(/\/$/, '')),
    bytes: bridgeFactorySeedBytes(document),
  };
}

// The facts of a bridge factory that the completed root deployed. `evidence` is the bridge factory evidence of
// prepare_root_inputs, with the L2 contracts of the factory when its seed has `verification`, `unit` is the result of
// the bridgeFactory module, and `vks` has the SHA-256 of each refund verification key that build_refund_verifiers
// wrote. A seed can pin an existing CertManager and NitroValidator; the module then has them as externals in place of
// its own contracts.
export function bridgeFactoryFacts(input: {
  evidence: Record<string, unknown>;
  unit: UnitResult;
  seed: CatalogRef;
  chainId: number;
  vks: { frozenNotes: string; frozenDeposits: string; unprocessedDeposit: string };
  sourceCommit: string;
  proofOf: (contract: StateResource, name: string) => DeploymentProof;
}): Record<string, unknown> {
  const { evidence, unit, vks, proofOf } = input;
  const contract = (name: string) => unitResource(unit, 'contract', name);
  const tee = (pinned: string, deployed: string) => (unit.external?.[pinned] ?? contract(deployed)).address;
  const environment = stringField(evidence.environment, 'environment', environmentName);
  const bridgeFactoryId = parseUnitId('bridgeFactory', evidence.bridgeFactoryId, 'bridgeFactoryId');
  return {
    stage: 'verified',
    environment,
    bridgeFactoryId,
    workspace: evidence.workspace ?? environment,
    ...(evidence.deploymentId === undefined ? {} : { deploymentId: evidence.deploymentId }),
    sourceCommit: input.sourceCommit,
    seed: input.seed,
    l1ChainId: input.chainId,
    l1GenesisHash: evidence.genesisHash,
    rollupVersion: evidence.rollupVersion,
    rollup: evidence.rollup,
    hostRelease: evidence.hostRelease,
    pcr0: evidence.pcr0,
    pcr0Hash: evidence.pcr0Hash,
    owner: evidence.owner,
    teeRegistry: contract('teeRegistry').address,
    portalFactory: contract('portalFactory').address,
    certManager: tee('teeCertManager', 'certManager'),
    nitroValidator: tee('teeNitroValidator', 'nitroValidator'),
    frozenNotesRefundVerifier: contract('frozenNotesVerifier').address,
    frozenDepositsRefundVerifier: contract('frozenDepositsVerifier').address,
    unprocessedDepositRefundVerifier: contract('unprocessedDepositVerifier').address,
    frozenNotesRefundVkSha256: vks.frozenNotes,
    frozenDepositsRefundVkSha256: vks.frozenDeposits,
    unprocessedDepositRefundVkSha256: vks.unprocessedDeposit,
    teeRegistryDeployment: proofOf(contract('teeRegistry'), 'TeeRegistry'),
    portalFactoryDeployment: proofOf(contract('portalFactory'), 'PortalFactory'),
    ...(evidence.verification === undefined
      ? {}
      : { verification: parseVerificationDeployment(evidence.verification, 'verification evidence') }),
  };
}

// Publishes a revision of the bridge factory. Only the providers, the policies and the tiers of its L2 contracts can
// change, and only grow, so a rerun that verifies the same contracts publishes nothing and returns the current
// reference.
export function publishBridgeFactoryFacts(raw: Record<string, unknown>, bucket: string): CatalogRef {
  const { store, bridgeFactoryId, candidate } = bridgeFactoryRevision(raw, bucket);
  return publishRevision(store, bridgeFactoryUnit, bridgeFactoryId, candidate).ref;
}

// The current revision of the bridge factory when these facts would publish nothing.
export function unchangedBridgeFactory(raw: Record<string, unknown>, bucket: string): CatalogRef | undefined {
  const { store, bridgeFactoryId, candidate } = bridgeFactoryRevision(raw, bucket);
  return unchangedRevision(store, bridgeFactoryUnit, bridgeFactoryId, candidate);
}

// The revision that these facts give, checked against the checked-in seed and the host release.
function bridgeFactoryRevision(raw: Record<string, unknown>, bucket: string) {
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const env = deployEnvironment();
  const environment = env.name;
  const sourceCommit = cleanCommit();
  const facts = parseBridgeFactoryFacts(raw);
  requireValue(facts.environment === environment, 'bridge factory receipt environment differs from TARGET_ENVIRONMENT');
  requireValue(facts.sourceCommit === sourceCommit, 'bridge factory receipt source commit differs from clean HEAD');
  requireL1Chain(env.chain, raw, 'bridge factory receipt chain differs from the environment chain');
  const remoteSeed = fetchCatalogBytes(bucket, facts.seed);
  const checkedIn = readBridgeFactorySeedDocument(environment, facts.bridgeFactoryId);
  requireValue(
    remoteSeed.equals(bridgeFactorySeedBytes(checkedIn)),
    'remote deployment seed differs from checked-in deployment',
  );
  const seed = parseBridgeFactorySeed(parseJson(remoteSeed, 'bridge factory seed'));
  requireValue(
    facts.rollupVersion === seed.rollupVersion,
    'bridge factory receipt rollup version differs from its seed',
  );
  // The TeeRegistry accepts the PCR0 of the host release that the receipt names.
  const host = hostMeasurement(bucket, environment, facts.hostRelease);
  requireValue(facts.pcr0.toLowerCase() === host.pcr0, 'bridge factory PCR0 differs from its host release');
  requireValue(facts.pcr0Hash.toLowerCase() === pcr0Hash(facts.pcr0), 'bridge factory PCR0 hash differs from its PCR0');
  const { stage: _stage, environment: _environment, bridgeFactoryId, ...body } = facts;
  const candidate: Candidate<BridgeFactoryBody> = { ...body, stage: 'verified', requires: {} };
  const store = s3Store(bucket, environment);
  // A revision keeps every provider, policy and tier of the current one. The anchor fixes the owner and the DepositAuth,
  // and that the factory has L2 contracts or none.
  const recorded = readCurrentBridgeFactory(store, bridgeFactoryId)?.record.verification;
  if (recorded && facts.verification) requireVerificationGrowth(recorded, facts.verification);
  return { store, bridgeFactoryId, candidate };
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
