import type { StateResource } from 'etherplan';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { type BridgeFactoryBody, readCurrentBridgeFactory } from '../bridge_factory/bridge_factory_receipt.js';
import {
  cleanCommit,
  hex40,
  hex64,
  parseJson,
  record,
  requireIgnoredOutput as requireIgnored,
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
} from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Candidate,
  type RevisionOptions,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireDependency,
  s3Store,
  unchangedRevision,
} from '../lib/unit_record.js';
import {
  type DeploymentProof,
  type OwnerCalls,
  type UnitResult,
  deploymentProof,
  parseOwnerCalls,
  settledOwnerCalls,
  unitResource,
} from '../lib/unit_result.js';
import { deriveClaimFpcAddress } from './derive_claim_fpc_address.js';
import { deploymentSeedBytes, parseSeed, readSeedDocument } from './parse_bridge_seed.js';
import { type TokenImmutables, parseTokenImmutables } from './token_immutables.js';

const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

// A withdrawal executor an earlier revision used. Withdrawals initiated on L2 name their executor, so the relayer keeps
// finalizing for it with the withdrawal subsidy that was bound to it.
export type RetiredExecutor = {
  plainWithdrawalExecutor: string;
  withdrawalSubsidy: string | null;
  revision: CatalogRef;
};

// The L2 token a bridge run published and locked. The token address commits to the immutables, and the class-update
// delay was locked at the checkpointed tip. `action` and `txHash` are the first run's evidence.
export type L2Deployment = {
  address: string;
  classId: string;
  immutables: TokenImmutables;
  immutablesHash: string;
  locked: true;
  verifiedAt: 'checkpointed';
  action?: string;
  txHash?: string;
};

// A bridge's own fields: what one bridge run verifies, without the record envelope.
export type BridgeBody = {
  ownerCalls?: OwnerCalls;
  workspace: string;
  sourceCommit: string;
  seed: CatalogRef;
  l1ChainId: number;
  l1GenesisHash: string;
  rollupVersion: string;
  rollup: string;
  // The Portal its bridge factory's PortalFactory deployed, at the address predictPortalAddress gives.
  portal: string;
  token: string;
  // The Portal's transaction cap, which is also the token's largest note.
  txAmountCap: string;
  // The bridge factory's contracts that the Portal and the token are bound to.
  teeRegistry: string;
  portalFactory: string;
  proverSubsidy: string;
  // The withdrawal executor's SUBSIDY(), which its constructor created.
  withdrawalSubsidy: string | null;
  withdrawalPriceFeed: string | null;
  plainWithdrawalExecutor: string;
  // The second withdrawal executor, which reads the packed stablecoin payload, and its withdrawal subsidy. Both are
  // null in a revision that did not deploy them.
  stablecoinWithdrawalExecutor: string | null;
  stablecoinWithdrawalSubsidy: string | null;
  firstProverProofSubmitter: string;
  fpcFunder: string;
  // The bridge factory's refund verifiers, which the Portal reads from its PortalFactory.
  frozenNotesRefundVerifier: string;
  frozenDepositsRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositsRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  // The ClaimFPC that the FPC funder pays. Each revision takes it from the seed. Records from before the seed named it
  // have no password hash.
  claimFpc: ClaimFpc & { passwordHash?: string };
  // The first ClaimFPC of a bridge that was published while the ClaimFPC was fixed. It stays in the anchor of that
  // bridge, so the bridge keeps its identity. It is null for a later bridge.
  legacyClaimFpc: ClaimFpc | null;
  // The deployPortal transaction: its PortalDeployed log proves that the PortalFactory created the Portal.
  portalDeployment: DeploymentProof;
  l2Artifact: CatalogRef & { classId: string };
  l2Deployment: L2Deployment;
  peripheryDeployment: {
    plainWithdrawalExecutor: DeploymentProof;
    firstProverProofSubmitter: DeploymentProof;
    proverSubsidy: DeploymentProof;
    // The executor's creation transaction, with the runtime hash of the subsidy that it created.
    withdrawalSubsidy: DeploymentProof | null;
    stablecoinWithdrawalExecutor: DeploymentProof | null;
    stablecoinWithdrawalSubsidy: DeploymentProof | null;
    fpcFunder: DeploymentProof;
  };
};

// The verified bridge facts consumed by the publisher: the body, its bridge ID and environment.
export type BridgeFacts = BridgeBody & { stage: 'verified'; environment: string; bridgeId: string };

type ClaimFpc = { beneficiary: string; classId: string; salt: string };

type BridgeRevision = BridgeBody & { retiredExecutors: RetiredExecutor[] };
type BridgeCandidate = Candidate<BridgeRevision>;
export type BridgeReceipt = UnitRecord<BridgeRevision>;

// A bridge's fixed values: its seed and chain, the Portal, everything constructed into it, and the token. Every
// revision of a bridge has the same values, so they hash to the same anchorSha256. The bridge factory is fixed
// through the anchor's requires.bridgeFactory. The token artifact counts by its class ID: a rebuild can change the
// artifact's bytes without changing the token.
const fixedFields = [
  'seed',
  'l1ChainId',
  'l1GenesisHash',
  'rollupVersion',
  'rollup',
  'portal',
  'token',
  'txAmountCap',
  'teeRegistry',
  'portalFactory',
  'frozenNotesRefundVerifier',
  'frozenDepositsRefundVerifier',
  'unprocessedDepositRefundVerifier',
  'frozenNotesRefundVkSha256',
  'frozenDepositsRefundVkSha256',
  'unprocessedDepositRefundVkSha256',
  'portalDeployment',
] as const satisfies readonly (keyof BridgeBody)[];

// The contracts that the Portal does not bind, and their configuration evidence.
const peripheryFields = [
  'ownerCalls',
  'plainWithdrawalExecutor',
  'stablecoinWithdrawalExecutor',
  'stablecoinWithdrawalSubsidy',
  'firstProverProofSubmitter',
  'proverSubsidy',
  'withdrawalSubsidy',
  'withdrawalPriceFeed',
  'fpcFunder',
  'claimFpc',
  'peripheryDeployment',
] as const satisfies readonly (keyof BridgeBody)[];

// A record from before the seed named the ClaimFPC has no legacyClaimFpc and no password hash: its ClaimFPC is the
// legacy one. The anchor reads this from the raw candidate too, so both agree.
function legacyClaimFpcOf(body: Pick<BridgeBody, 'claimFpc' | 'legacyClaimFpc'>): ClaimFpc | null {
  if (body.legacyClaimFpc !== undefined) return body.legacyClaimFpc;
  if (body.claimFpc.passwordHash !== undefined) return null;
  const { beneficiary, classId, salt } = body.claimFpc;
  return { beneficiary, classId, salt };
}

function parseClaimFpc(claim: Record<string, unknown>, name: string): ClaimFpc {
  return {
    beneficiary: stringField(claim.beneficiary, `${name}.beneficiary`, bytes32),
    classId: stringField(claim.classId, `${name}.classId`, bytes32),
    salt: stringField(claim.salt, `${name}.salt`, bytes32),
  };
}

const pick = (body: BridgeBody, fields: readonly (keyof BridgeBody)[]) =>
  Object.fromEntries(fields.map(field => [field, body[field]]));

// A field that a revision from before the field existed does not have. Such a revision reads as null.
const nullable = <T>(value: unknown, parse: (value: unknown) => T): T | null =>
  value === undefined || value === null ? null : parse(value);

// The body fields of a bridge `id` in `environment`.
function parseBridgeBody(value: unknown, environment: string, bridgeId: string): BridgeBody {
  const r = record(value, 'bridge receipt');
  const portal = stringField(r.portal, 'portal', address);
  const token = stringField(r.token, 'token', bytes32);
  const withdrawalSubsidy =
    r.withdrawalSubsidy === null ? null : stringField(r.withdrawalSubsidy, 'withdrawalSubsidy', address);
  const withdrawalPriceFeed =
    r.withdrawalPriceFeed === null ? null : stringField(r.withdrawalPriceFeed, 'withdrawalPriceFeed', address);
  requireValue((withdrawalSubsidy === null) === (withdrawalPriceFeed === null), 'withdrawal fields must be paired');
  const txAmountCap = stringField(r.txAmountCap, 'txAmountCap', decimal);
  const teeRegistry = stringField(r.teeRegistry, 'teeRegistry', address);
  const claim = record(r.claimFpc, 'claimFpc');
  const claimFpc = parseClaimFpc(claim, 'claimFpc');
  const legacy = legacyClaimFpcOf(r as Pick<BridgeBody, 'claimFpc' | 'legacyClaimFpc'>);
  const legacyClaimFpc = legacy === null ? null : parseClaimFpc(record(legacy, 'legacyClaimFpc'), 'legacyClaimFpc');
  const l2 = record(r.l2Deployment, 'l2Deployment');
  requireValue(
    stringField(l2.address, 'l2Deployment.address', bytes32).toLowerCase() === token.toLowerCase(),
    'L2 deployment address differs from token',
  );
  const immutables = parseTokenImmutables(l2.immutables, 'l2Deployment.immutables');
  requireValue(
    immutables.portal.toLowerCase() === portal.toLowerCase(),
    'L2 token immutables name another Portal than the bridge Portal',
  );
  requireValue(
    immutables.teeRegistry.toLowerCase() === teeRegistry.toLowerCase(),
    'L2 token immutables name another TeeRegistry than the bridge',
  );
  requireValue(immutables.maxNoteAmount === txAmountCap, 'L2 token max note amount differs from the Portal cap');
  requireValue(l2.locked === true, 'L2 token has not locked its class-update delay');
  requireValue(l2.verifiedAt === 'checkpointed', 'L2 token has not reached the checkpointed gate');
  const artifact = record(r.l2Artifact, 'l2Artifact');
  const artifactRef = parseCatalogRef(artifact, environment, 'artifacts/contracts/l2-token/');
  requireValue(
    artifactRef.path === catalogPath(environment, `artifacts/contracts/l2-token/${artifactRef.sha256}/OxideToken.json`),
    'invalid L2 artifact path',
  );
  const classId = stringField(artifact.classId, 'l2Artifact.classId', bytes32);
  requireValue(
    classId.toLowerCase() === stringField(l2.classId, 'l2Deployment.classId', bytes32).toLowerCase(),
    'L2 artifact class ID differs from deployed token',
  );
  requireValue(Number.isSafeInteger(r.l1ChainId) && (r.l1ChainId as number) > 0, 'invalid L1 chain ID');
  const seed = parseCatalogRef(r.seed, environment, `deployments/seeds/bridges/${bridgeId}/`);
  requireValue(
    seed.path === catalogPath(environment, `deployments/seeds/bridges/${bridgeId}/${seed.sha256}.json`),
    'invalid seed catalog path',
  );
  const periphery = record(r.peripheryDeployment, 'peripheryDeployment');
  requireValue(
    (periphery.withdrawalSubsidy === null) === (withdrawalSubsidy === null),
    'withdrawal subsidy deployment proof differs from withdrawalSubsidy',
  );
  const stablecoin = {
    executor: nullable(r.stablecoinWithdrawalExecutor, value =>
      stringField(value, 'stablecoinWithdrawalExecutor', address),
    ),
    subsidy: nullable(r.stablecoinWithdrawalSubsidy, value =>
      stringField(value, 'stablecoinWithdrawalSubsidy', address),
    ),
    executorProof: nullable(periphery.stablecoinWithdrawalExecutor, value =>
      deploymentProof(value, 'peripheryDeployment.stablecoinWithdrawalExecutor'),
    ),
    subsidyProof: nullable(periphery.stablecoinWithdrawalSubsidy, value =>
      deploymentProof(value, 'peripheryDeployment.stablecoinWithdrawalSubsidy'),
    ),
  };
  requireValue(
    Object.values(stablecoin).every(value => value === null) ||
      Object.values(stablecoin).every(value => value !== null),
    'stablecoin withdrawal executor fields and deployment proofs must be paired',
  );
  const workspace = stringField(r.workspace, 'workspace', /^[a-z0-9_-]+$/);
  requireValue(
    workspace === environment || workspace === `${environment}__${bridgeId}`,
    'bridge workspace differs from bridge identity',
  );
  return {
    workspace,
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    ...(r.ownerCalls === undefined ? {} : { ownerCalls: parseOwnerCalls(r.ownerCalls) }),
    seed,
    l1ChainId: r.l1ChainId as number,
    l1GenesisHash: stringField(r.l1GenesisHash, 'l1GenesisHash', bytes32),
    rollupVersion: stringField(r.rollupVersion, 'rollupVersion', decimal),
    rollup: stringField(r.rollup, 'rollup', address),
    portal,
    token,
    txAmountCap,
    teeRegistry,
    portalFactory: stringField(r.portalFactory, 'portalFactory', address),
    proverSubsidy: stringField(r.proverSubsidy, 'proverSubsidy', address),
    withdrawalSubsidy,
    withdrawalPriceFeed,
    plainWithdrawalExecutor: stringField(r.plainWithdrawalExecutor, 'plainWithdrawalExecutor', address),
    stablecoinWithdrawalExecutor: stablecoin.executor,
    stablecoinWithdrawalSubsidy: stablecoin.subsidy,
    firstProverProofSubmitter: stringField(r.firstProverProofSubmitter, 'firstProverProofSubmitter', address),
    fpcFunder: stringField(r.fpcFunder, 'fpcFunder', address),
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
    claimFpc: {
      ...claimFpc,
      ...(claim.passwordHash === undefined
        ? {}
        : { passwordHash: stringField(claim.passwordHash, 'claimFpc.passwordHash', bytes32) }),
    },
    legacyClaimFpc,
    portalDeployment: deploymentProof(r.portalDeployment, 'portalDeployment'),
    l2Artifact: { ...artifactRef, classId },
    l2Deployment: {
      address: token,
      classId,
      immutables,
      immutablesHash: stringField(l2.immutablesHash, 'l2Deployment.immutablesHash', bytes32),
      locked: true,
      verifiedAt: 'checkpointed',
      ...(l2.action === undefined ? {} : { action: stringField(l2.action, 'l2Deployment.action') }),
      ...(l2.txHash === undefined ? {} : { txHash: stringField(l2.txHash, 'l2Deployment.txHash', bytes32) }),
    },
    peripheryDeployment: {
      plainWithdrawalExecutor: deploymentProof(
        periphery.plainWithdrawalExecutor,
        'peripheryDeployment.plainWithdrawalExecutor',
      ),
      firstProverProofSubmitter: deploymentProof(
        periphery.firstProverProofSubmitter,
        'peripheryDeployment.firstProverProofSubmitter',
      ),
      proverSubsidy: deploymentProof(periphery.proverSubsidy, 'peripheryDeployment.proverSubsidy'),
      withdrawalSubsidy:
        periphery.withdrawalSubsidy === null
          ? null
          : deploymentProof(periphery.withdrawalSubsidy, 'peripheryDeployment.withdrawalSubsidy'),
      stablecoinWithdrawalExecutor: stablecoin.executorProof,
      stablecoinWithdrawalSubsidy: stablecoin.subsidyProof,
      fpcFunder: deploymentProof(periphery.fpcFunder, 'peripheryDeployment.fpcFunder'),
    },
  };
}

export function parseBridgeFacts(value: unknown): BridgeFacts {
  const r = record(value, 'bridge receipt');
  requireValue(r.stage === 'verified', 'not a bridge receipt');
  const environment = stringField(r.environment, 'environment', environmentName);
  const bridgeId = parseUnitId('bridge', r.bridgeId, 'bridgeId');
  return { ...parseBridgeBody(r, environment, bridgeId), stage: 'verified', environment, bridgeId };
}

export const bridgeUnit: UnitSpec<BridgeBody & { retiredExecutors: RetiredExecutor[] }> = {
  kind: 'bridge',
  stages: ['verified'],
  anchoredBy: ['bridgeFactory'],
  fixed: body => {
    const legacy = legacyClaimFpcOf(body);
    return { ...pick(body, fixedFields), l2Artifact: body.l2Artifact.classId, ...(legacy ? { claimFpc: legacy } : {}) };
  },
  facts: body => pick(body, peripheryFields),
  parseBody: (r, { id, environment, previous, requires }) => {
    requireL1Chain(
      environmentChain(environment),
      r,
      'bridge receipt was deployed on another chain than its environment',
    );
    requireDependency(requires, 'bridgeFactory', 'bridgeFactory', 'identity');
    const body = parseBridgeBody(r, environment, id);
    requireValue(Array.isArray(r.retiredExecutors), 'retiredExecutors must be a list');
    const retiredExecutors = r.retiredExecutors.map((value, index) => {
      const retired = record(value, `retiredExecutors[${index}]`);
      const revision = parseRevisionRef(retired.revision, environment, 'bridge', `retiredExecutors[${index}].revision`);
      requireValue(revision.id === id, `retiredExecutors[${index}] names another bridge`);
      return {
        plainWithdrawalExecutor: stringField(
          retired.plainWithdrawalExecutor,
          `retiredExecutors[${index}].plainWithdrawalExecutor`,
          address,
        ),
        withdrawalSubsidy:
          retired.withdrawalSubsidy === null
            ? null
            : stringField(retired.withdrawalSubsidy, `retiredExecutors[${index}].withdrawalSubsidy`, address),
        revision: revision.ref,
      };
    });
    requireValue(previous !== null || retiredExecutors.length === 0, 'a first bridge revision retires no executor');
    requireValue(
      retiredExecutors.every(
        retired => retired.plainWithdrawalExecutor.toLowerCase() !== body.plainWithdrawalExecutor.toLowerCase(),
      ),
      'the current withdrawal executor is listed as retired',
    );
    return { ...body, retiredExecutors };
  },
};

export function readBridge(store: Store, ref: unknown): BridgeReceipt {
  return readRecord(store, bridgeUnit, ref);
}

function requireIgnoredOutput(file: string): string {
  return requireIgnored(file, 'bridge receipt output');
}

// Fails unless a bridge uses the chain, L2, contracts and refund verifiers of `factory`.
export function requireBridgeFactory(bridge: BridgeBody, factory: BridgeFactoryBody): void {
  requireValue(
    bridge.l1ChainId === factory.l1ChainId &&
      bridge.l1GenesisHash.toLowerCase() === factory.l1GenesisHash.toLowerCase(),
    'bridge and bridge factory are on different L1 chains',
  );
  requireValue(
    bridge.rollupVersion === factory.rollupVersion && bridge.rollup.toLowerCase() === factory.rollup.toLowerCase(),
    'bridge and bridge factory serve different L2s',
  );
  for (const field of [
    'teeRegistry',
    'portalFactory',
    'frozenNotesRefundVerifier',
    'frozenDepositsRefundVerifier',
    'unprocessedDepositRefundVerifier',
    'frozenNotesRefundVkSha256',
    'frozenDepositsRefundVkSha256',
    'unprocessedDepositRefundVkSha256',
  ] as const) {
    requireValue(
      bridge[field].toLowerCase() === factory[field].toLowerCase(),
      `bridge ${field} differs from its bridge factory`,
    );
  }
}

// The facts of a bridge that the completed root deployed. `factory` has the facts of its bridge factory, `evidence`
// is the bridge evidence of prepare_root_inputs, `binding` is its Portal binding, and `unit` is the result of its
// bridge module. The constructor of the plain withdrawal executor creates its subsidy, so the subsidy has the
// creation transaction of the executor and the runtime that Etherplan pinned for the child. `proofOf` gives the
// creation proof of a contract: the recorded proof for a comparison with the current revision, and the proof read
// again on the chain for a record that the run writes.
export function bridgeFacts(input: {
  factory: Record<string, unknown>;
  evidence: Record<string, unknown>;
  binding: Record<string, unknown>;
  txAmountCap: string;
  unit: UnitResult;
  portalDeployment: DeploymentProof;
  seed: CatalogRef;
  l2Artifact: CatalogRef & { classId: string };
  rpc: string;
  proofOf: (contract: StateResource, name: string) => DeploymentProof;
}): Record<string, unknown> {
  const { factory, evidence, unit, rpc } = input;
  const contract = (name: string) => unitResource(unit, 'contract', name);
  const proof = (name: string) => input.proofOf(contract(name), name);
  const executor = contract('plainWithdrawalExecutor');
  const executorProof = proof('plainWithdrawalExecutor');
  const created = executor.creationProof!;
  const subsidy = 'createdCode' in created ? created.createdCode : [];
  requireValue(
    subsidy.length === 1 && subsidy[0]!.getter === 'SUBSIDY' && subsidy[0]!.createNonce === 1,
    'the plain withdrawal executor has no single pinned SUBSIDY child of its constructor',
  );
  const bridgeId = parseUnitId('bridge', evidence.id, 'bridgeId');
  return {
    stage: 'verified',
    environment: factory.environment,
    bridgeId,
    workspace: String(factory.environment),
    sourceCommit: factory.sourceCommit,
    ownerCalls: settledOwnerCalls(unit, rpc, String(factory.owner)),
    seed: input.seed,
    l1ChainId: factory.l1ChainId,
    l1GenesisHash: factory.l1GenesisHash,
    rollupVersion: factory.rollupVersion,
    rollup: factory.rollup,
    portal: input.binding.portal,
    token: input.binding.l2Token,
    txAmountCap: input.txAmountCap,
    teeRegistry: factory.teeRegistry,
    portalFactory: factory.portalFactory,
    proverSubsidy: contract('proverSubsidy').address,
    withdrawalSubsidy: subsidy[0]!.address,
    withdrawalPriceFeed: unitResource(unit, 'external', 'withdrawalPriceFeed').address,
    plainWithdrawalExecutor: executor.address,
    stablecoinWithdrawalExecutor: contract('stablecoinWithdrawalExecutor').address,
    stablecoinWithdrawalSubsidy: contract('stablecoinWithdrawalSubsidy').address,
    firstProverProofSubmitter: contract('firstProverProofSubmitter').address,
    fpcFunder: contract('fpcFunder').address,
    frozenNotesRefundVerifier: factory.frozenNotesRefundVerifier,
    frozenDepositsRefundVerifier: factory.frozenDepositsRefundVerifier,
    unprocessedDepositRefundVerifier: factory.unprocessedDepositRefundVerifier,
    frozenNotesRefundVkSha256: factory.frozenNotesRefundVkSha256,
    frozenDepositsRefundVkSha256: factory.frozenDepositsRefundVkSha256,
    unprocessedDepositRefundVkSha256: factory.unprocessedDepositRefundVkSha256,
    claimFpc: {
      beneficiary: record(evidence.fpcFunder, 'FPC funder evidence').l2Beneficiary,
      ...record(evidence.claimFpc, 'ClaimFPC evidence'),
    },
    portalDeployment: input.portalDeployment,
    l2Artifact: input.l2Artifact,
    l2Deployment: evidence.l2Deployment,
    peripheryDeployment: {
      plainWithdrawalExecutor: executorProof,
      firstProverProofSubmitter: proof('firstProverProofSubmitter'),
      proverSubsidy: proof('proverSubsidy'),
      withdrawalSubsidy: { ...executorProof, codeHash: subsidy[0]!.codeHash },
      stablecoinWithdrawalExecutor: proof('stablecoinWithdrawalExecutor'),
      stablecoinWithdrawalSubsidy: proof('stablecoinWithdrawalSubsidy'),
      fpcFunder: proof('fpcFunder'),
    },
  };
}

// Publishes the bridge's first bridge revision, or a new one when only the periphery changed. A rerun that verifies
// the current facts again publishes nothing and returns the current reference.
export async function publishBridgeFacts(raw: Record<string, unknown>, bucket: string): Promise<CatalogRef> {
  const { store, bridgeId, candidate, options } = await bridgeRevision(raw, bucket);
  return publishRevision(store, bridgeUnit, bridgeId, candidate, options).ref;
}

// The current revision of the bridge when these facts would publish nothing.
export async function unchangedBridge(raw: Record<string, unknown>, bucket: string): Promise<CatalogRef | undefined> {
  const { store, bridgeId, candidate, options } = await bridgeRevision(raw, bucket);
  return unchangedRevision(store, bridgeUnit, bridgeId, candidate, options);
}

// The revision that these facts give, checked against the checked-in seed and the bridge factory: the candidate and
// what a later revision keeps from the current one.
async function bridgeRevision(raw: Record<string, unknown>, bucket: string) {
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const env = deployEnvironment();
  const environment = env.name;
  const sourceCommit = cleanCommit();
  const facts = parseBridgeFacts(raw);
  requireValue(facts.environment === environment, 'bridge receipt environment differs from TARGET_ENVIRONMENT');
  requireValue(facts.sourceCommit === sourceCommit, 'bridge receipt source commit differs from clean HEAD');
  const remoteSeed = fetchCatalogBytes(bucket, facts.seed);
  const seed = parseSeed(parseJson(remoteSeed, 'bridge seed'));
  // The published seed names the bridge factory of the run; the checked-in seed gives everything else.
  const checkedIn = readSeedDocument(environment, facts.bridgeId, seed.bridgeFactory);
  requireValue(
    remoteSeed.equals(deploymentSeedBytes(checkedIn)),
    'remote deployment seed differs from checked-in deployment',
  );
  requireL1Chain(env.chain, raw, 'bridge receipt chain differs from the environment chain');
  requireValue(raw.rollupVersion === seed.rollupVersion, 'bridge receipt rollup version differs from its seed');
  requireValue(facts.txAmountCap === seed.txAmountCap, 'bridge receipt transaction cap differs from its seed');
  const { immutables } = facts.l2Deployment;
  requireValue(
    immutables.name === checkedIn.token.name &&
      immutables.symbol === checkedIn.token.symbol &&
      immutables.decimals === checkedIn.token.decimals,
    'L2 token metadata differs from the checked-in seed',
  );
  // The Portal, its verifiers and the token's TeeRegistry come from the seed's bridge factory.
  const store = s3Store(bucket, environment);
  const factory = readCurrentBridgeFactory(store, seed.bridgeFactory);
  requireValue(factory, `bridge factory ${seed.bridgeFactory} has no revision`);
  requireBridgeFactory(facts, factory.record);
  const requires = { bridgeFactory: dependency('identity', factory.ref, factory.record) };
  // The ClaimFPC is the one the checked-in seed names. A bridge that was published while the ClaimFPC was fixed keeps
  // its first ClaimFPC in its anchor.
  const { claimFpc } = facts;
  requireValue(
    claimFpc.classId.toLowerCase() === checkedIn.claimFpc.classId &&
      claimFpc.salt.toLowerCase() === checkedIn.claimFpc.salt &&
      claimFpc.passwordHash?.toLowerCase() === checkedIn.claimFpc.passwordHash &&
      claimFpc.beneficiary.toLowerCase() === (await deriveClaimFpcAddress(checkedIn.claimFpc)).toLowerCase(),
    'bridge receipt ClaimFPC differs from the checked-in seed',
  );
  const legacyClaimFpc = readCurrent(store, bridgeUnit, facts.bridgeId)?.record.legacyClaimFpc ?? null;
  // The facts file's other fields pass through. The record envelope takes the stage, environment and bridge ID.
  const { stage: _stage, environment: _environment, bridgeId: _bridgeId, ...evidence } = raw;
  const { stage: _kind, environment: _scope, bridgeId, ...body } = facts;
  const candidate: BridgeCandidate = {
    ...evidence,
    ...body,
    legacyClaimFpc,
    stage: 'verified',
    requires,
    retiredExecutors: [],
  };
  const options: RevisionOptions<BridgeRevision> = {
    // A later revision keeps the first run's fixed values and token evidence, and takes only the new periphery.
    carry: (current, next) => {
      const stored = current.record;
      const executor = (value: { plainWithdrawalExecutor: string }) => value.plainWithdrawalExecutor.toLowerCase();
      const retired =
        executor(next) === executor(stored)
          ? []
          : [
              {
                plainWithdrawalExecutor: stored.plainWithdrawalExecutor,
                withdrawalSubsidy: stored.withdrawalSubsidy,
                revision: current.ref,
              },
            ];
      return {
        ...stored,
        ...pick(next, peripheryFields),
        sourceCommit,
        stage: 'verified',
        requires: next.requires,
        retiredExecutors: [...stored.retiredExecutors, ...retired].filter(item => executor(item) !== executor(next)),
      };
    },
  };
  return { store, bridgeId, candidate, options };
}

// publish_bridge_receipt BRIDGE_JSON RELEASES_BUCKET
export async function publishBridgeReceipt(args: string[]): Promise<void> {
  const [file, bucket, ...extra] = args;
  requireValue(file && bucket && extra.length === 0, 'usage: publish_bridge_receipt BRIDGE_JSON RELEASES_BUCKET');
  const raw = record(parseJson(readFileSync(requireIgnoredOutput(file)), 'bridge receipt'), 'bridge receipt');
  console.log(JSON.stringify(await publishBridgeFacts(raw, bucket), null, 2));
}

// Writes the bridge's current revision as current-bridge-ref.json and current-bridge.json, or neither before its first.
export function writeBridgeCurrent(args: string[]): void {
  const [bucket, bridgeId, directory, ...extra] = args;
  requireValue(bucket && bridgeId && directory && extra.length === 0, 'usage: bridge_current BUCKET BRIDGE_ID OUT_DIR');
  const environment = deployEnvironment().name;
  parseUnitId('bridge', bridgeId);
  const refFile = requireIgnoredOutput(path.join(directory, 'current-bridge-ref.json'));
  const receiptFile = requireIgnoredOutput(path.join(directory, 'current-bridge.json'));
  rmSync(refFile, { force: true });
  rmSync(receiptFile, { force: true });
  const current = readCurrent(s3Store(bucket, environment), bridgeUnit, bridgeId);
  if (!current) {
    console.log(`${bridgeId} has no bridge revision yet`);
    return;
  }
  mkdirSync(path.dirname(refFile), { recursive: true });
  writeFileSync(refFile, `${JSON.stringify(current.ref, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(receiptFile, `${JSON.stringify(fetchCatalogJson(bucket, current.ref), null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(current.ref, null, 2));
}

// The Portal and the contracts it is bound to. The PortalFactory deploys the Portal outside Etherplan, so the bridge
// project only verifies all of them.
const portalResources = [
  'external:registry',
  'external:underlying',
  'external:teeRegistry',
  'external:portalFactory',
  'external:oxidePortal',
];
const peripheryResources = [
  'contract:fpcFunder',
  'contract:plainWithdrawalExecutor',
  'contract:stablecoinWithdrawalExecutor',
  'contract:stablecoinWithdrawalSubsidy',
  'contract:firstProverProofSubmitter',
  'contract:proverSubsidy',
  'external:withdrawalPriceFeed',
  'call:setProverSubsidy',
];

// Run between plan and apply once a bridge has a bridge revision: the Portal and the contracts it is bound to are
// reused, and only periphery contracts may deploy.
export function checkBridgePlan(args: string[]): void {
  const [planFile, portal, ...extra] = args;
  requireValue(planFile && portal && extra.length === 0, 'usage: check_bridge_plan PLAN_JSON CURRENT_PORTAL');
  stringField(portal, 'current Portal', address);
  const plan = record(parseJson(readFileSync(planFile), 'bridge plan'), 'bridge plan');
  requireValue(Array.isArray(plan.resources), 'bridge plan has no resources');
  const resources = new Map(
    plan.resources.map(value => {
      const resource = record(value, 'bridge plan resource');
      return [stringField(resource.id, 'bridge plan resource ID'), resource];
    }),
  );
  for (const [id, resource] of resources) {
    if (portalResources.includes(id)) {
      requireValue(
        resource.action === 'reuse',
        `${id} would ${String(resource.action)}; the Portal and the contracts it is bound to ` +
          'are fixed for this bridge, so changing them needs a new bridge ID',
      );
    } else {
      requireValue(peripheryResources.includes(id), `unknown bridge resource ${id}`);
      requireValue(
        resource.action === 'reuse' ||
          resource.action === 'deploy' ||
          (id.startsWith('call:') && resource.action === 'call'),
        `${id} would ${String(resource.action)}`,
      );
    }
  }
  for (const id of portalResources) requireValue(resources.has(id), `bridge plan has no ${id}`);
  requireValue(
    String(resources.get('external:oxidePortal')!.address).toLowerCase() === portal.toLowerCase(),
    'bridge plan reuses another Portal than the current bridge revision',
  );
  const deploying = [...resources].filter(([, resource]) => resource.action === 'deploy').map(([id]) => id);
  console.log(`Bridge plan keeps ${portal}; deploying ${deploying.join(', ') || 'nothing'}`);
}

export async function fetchBridgeReceipt(args: string[]): Promise<void> {
  const [referenceFile, outputFile, expectedBucket, ...extra] = args;
  requireValue(
    referenceFile && outputFile && expectedBucket && extra.length === 0,
    'usage: fetch_bridge_receipt REF_JSON OUTPUT_JSON RELEASES_BUCKET',
  );
  const environment = deployEnvironment().name;
  const { ref } = parseRevisionRef(
    parseJson(readFileSync(referenceFile), 'bridge receipt reference'),
    environment,
    'bridge',
  );
  readBridge(s3Store(expectedBucket, environment), ref);
  const bytes = fetchCatalogBytes(expectedBucket, ref);
  const destination = requireIgnoredOutput(outputFile);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
}
