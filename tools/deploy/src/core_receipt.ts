import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { catalogPath, fetchCatalogBytes, parseCatalogRef, publishCatalogJson, readCatalogPointer, sha256,
  writeCatalogPointer, type CatalogPointer, type CatalogRef } from './catalog.js';
import { cleanCommit, hex40, hex64, parseJson, record, requireValue, root, run, stringField } from './lib/commands.js';
import { deployEnvironment } from './lib/environment.js';
import { bucketPattern } from './release_schema.js';

const label = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

type Json = Record<string, unknown>;

export type DeploymentProof = { blockNumber: string; transactionHash: string; blockHash: string; codeHash: string };

// A withdrawal executor an earlier revision used. Withdrawals burned on L2 name their executor, so the relayer keeps
// finalizing for it with the withdrawal subsidy that was bound to it.
export type RetiredExecutor = { plainWithdrawalExecutor: string; withdrawalSubsidy: string | null; revision: CatalogRef };

// The facts one core run verifies. A published revision adds the revision fields below.
export type CoreFacts = {
  schemaVersion: 4;
  stage: 'core';
  environment: string;
  bridgeId: string;
  workspace: string;
  sourceCommit: string;
  targetSha256: string;
  target: CatalogRef;
  l1ChainId: number;
  l1GenesisHash: string;
  rollupVersion: string;
  rollup: string;
  portal: string;
  token: string;
  proverSubsidy: string;
  withdrawalSubsidy: string | null;
  withdrawalPriceFeed: string | null;
  plainWithdrawalExecutor: string;
  fpcFunder: string;
  certManager: string;
  nitroValidator: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  claimFpc: { beneficiary: string; classId: string; salt: string };
  portalDeployment: DeploymentProof;
  l2Artifact: CatalogRef & { classId: string };
  peripheryDeployment: {
    plainWithdrawalExecutor: DeploymentProof; proverSubsidy: DeploymentProof; withdrawalSubsidy: DeploymentProof | null;
  };
};

export type CoreReceipt = CoreFacts & {
  anchorSha256: string;
  previous: CatalogRef | null;
  retiredExecutors: RetiredExecutor[];
};

// A bridge's fixed identity: the Portal, everything constructed into it, the token and the target. Every revision of
// a bridge has the same values, so they hash to the same anchorSha256.
const fixedFields = ['environment', 'bridgeId', 'workspace', 'targetSha256', 'target', 'l1ChainId', 'l1GenesisHash',
  'rollupVersion', 'rollup', 'portal', 'token', 'fpcFunder', 'certManager', 'nitroValidator',
  'frozenNotesRefundVerifier', 'frozenDepositRefundVerifier', 'unprocessedDepositRefundVerifier',
  'frozenNotesRefundVkSha256', 'frozenDepositRefundVkSha256', 'unprocessedDepositRefundVkSha256', 'claimFpc',
  'portalDeployment', 'l2Artifact'] as const satisfies readonly (keyof CoreFacts)[];

// The contracts that only point at the Portal. A new revision may redeploy them.
const peripheryFields = ['plainWithdrawalExecutor', 'proverSubsidy', 'withdrawalSubsidy', 'withdrawalPriceFeed',
  'peripheryDeployment'] as const satisfies readonly (keyof CoreFacts)[];

const canonical = (value: unknown): string => JSON.stringify(value).toLowerCase();

export function coreAnchorSha256(facts: CoreFacts): string {
  return sha256(Buffer.from(canonical(fixedFields.map(field => [field, facts[field]]))));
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

export function parseCoreFacts(value: unknown): CoreFacts {
  const r = record(value, 'core receipt');
  requireValue(r.schemaVersion === 4 && r.stage === 'core', 'unsupported core receipt schema or stage');
  const environment = stringField(r.environment, 'environment', label);
  const bridgeId = stringField(r.bridgeId, 'bridgeId', label);
  requireValue(bridgeId.startsWith(`brg-${environment}-`), 'bridgeId differs from environment');
  const portal = stringField(r.portal, 'portal', address);
  const token = stringField(r.token, 'token', bytes32);
  const withdrawalSubsidy = r.withdrawalSubsidy === null ? null : stringField(r.withdrawalSubsidy, 'withdrawalSubsidy', address);
  const withdrawalPriceFeed = r.withdrawalPriceFeed === null ? null : stringField(r.withdrawalPriceFeed, 'withdrawalPriceFeed', address);
  requireValue((withdrawalSubsidy === null) === (withdrawalPriceFeed === null), 'withdrawal fields must be paired');
  const claim = record(r.claimFpc, 'claimFpc');
  const l2 = record(r.l2Deployment, 'l2Deployment');
  requireValue(stringField(l2.address, 'l2Deployment.address', bytes32).toLowerCase() === token.toLowerCase(),
    'L2 deployment address differs from token');
  requireValue(stringField(l2.portal, 'l2Deployment.portal', address).toLowerCase() === portal.toLowerCase(),
    'L2 deployment Portal differs from core Portal');
  requireValue(l2.verifiedAt === 'checkpointed', 'L2 token has not reached the checkpointed gate');
  const artifact = record(r.l2Artifact, 'l2Artifact');
  const artifactRef = parseCatalogRef(artifact, environment, 'artifacts/contracts/l2-token/');
  requireValue(artifactRef.path === catalogPath(environment,
    `artifacts/contracts/l2-token/${artifactRef.sha256}/OxideToken.json`), 'invalid L2 artifact path');
  const classId = stringField(artifact.classId, 'l2Artifact.classId', bytes32);
  requireValue(classId.toLowerCase() === stringField(l2.classId, 'l2Deployment.classId', bytes32).toLowerCase(),
    'L2 artifact class ID differs from deployed token');
  const initialization = record(r.initialization, 'initialization');
  requireValue(initialization.action === 'initialized' || initialization.action === 'reused',
    'Portal initialization was not verified');
  requireValue(Number.isSafeInteger(r.l1ChainId) && (r.l1ChainId as number) > 0, 'invalid L1 chain ID');
  const targetSha256 = stringField(r.targetSha256, 'targetSha256', hex64);
  const target = parseCatalogRef(r.target, environment, `deployments/targets/${bridgeId}/`);
  requireValue(target.path === catalogPath(environment,
    `deployments/targets/${bridgeId}/${target.sha256}.json`), 'invalid target catalog path');
  requireValue(target.sha256 === targetSha256, 'target reference differs from targetSha256');
  const periphery = record(r.peripheryDeployment, 'peripheryDeployment');
  requireValue((periphery.withdrawalSubsidy === null) === (withdrawalSubsidy === null),
    'withdrawal subsidy deployment proof differs from withdrawalSubsidy');
  return {
    schemaVersion: 4,
    stage: 'core',
    environment,
    bridgeId,
    workspace: stringField(r.workspace, 'workspace', /^[a-z0-9_-]+$/),
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    targetSha256,
    target,
    l1ChainId: r.l1ChainId as number,
    l1GenesisHash: stringField(r.l1GenesisHash, 'l1GenesisHash', bytes32),
    rollupVersion: stringField(r.rollupVersion, 'rollupVersion', decimal),
    rollup: stringField(r.rollup, 'rollup', address),
    portal,
    token,
    proverSubsidy: stringField(r.proverSubsidy, 'proverSubsidy', address),
    withdrawalSubsidy,
    withdrawalPriceFeed,
    plainWithdrawalExecutor: stringField(r.plainWithdrawalExecutor, 'plainWithdrawalExecutor', address),
    fpcFunder: stringField(r.fpcFunder, 'fpcFunder', address),
    certManager: stringField(r.certManager, 'certManager', address),
    nitroValidator: stringField(r.nitroValidator, 'nitroValidator', address),
    frozenNotesRefundVerifier: stringField(r.frozenNotesRefundVerifier, 'frozenNotesRefundVerifier', address),
    frozenDepositRefundVerifier: stringField(r.frozenDepositRefundVerifier, 'frozenDepositRefundVerifier', address),
    unprocessedDepositRefundVerifier: stringField(r.unprocessedDepositRefundVerifier,
      'unprocessedDepositRefundVerifier', address),
    frozenNotesRefundVkSha256: stringField(r.frozenNotesRefundVkSha256, 'frozenNotesRefundVkSha256', hex64),
    frozenDepositRefundVkSha256: stringField(r.frozenDepositRefundVkSha256, 'frozenDepositRefundVkSha256', hex64),
    unprocessedDepositRefundVkSha256: stringField(r.unprocessedDepositRefundVkSha256,
      'unprocessedDepositRefundVkSha256', hex64),
    claimFpc: {
      beneficiary: stringField(claim.beneficiary, 'claimFpc.beneficiary', bytes32),
      classId: stringField(claim.classId, 'claimFpc.classId', bytes32),
      salt: stringField(claim.salt, 'claimFpc.salt', bytes32),
    },
    portalDeployment: deploymentProof(r.portalDeployment, 'portalDeployment'),
    l2Artifact: { ...artifactRef, classId },
    peripheryDeployment: {
      plainWithdrawalExecutor: deploymentProof(periphery.plainWithdrawalExecutor,
        'peripheryDeployment.plainWithdrawalExecutor'),
      proverSubsidy: deploymentProof(periphery.proverSubsidy, 'peripheryDeployment.proverSubsidy'),
      withdrawalSubsidy: periphery.withdrawalSubsidy === null ? null :
        deploymentProof(periphery.withdrawalSubsidy, 'peripheryDeployment.withdrawalSubsidy'),
    },
  };
}

export function parseCoreReceipt(value: unknown): CoreReceipt {
  const r = record(value, 'core receipt');
  const facts = parseCoreFacts(r);
  const anchorSha256 = stringField(r.anchorSha256, 'anchorSha256', hex64);
  requireValue(anchorSha256 === coreAnchorSha256(facts), 'core receipt anchorSha256 differs from its fixed fields');
  const revisions = `deployments/bridge/${facts.bridgeId}/`;
  const previous = r.previous === null ? null : parseCatalogRef(r.previous, facts.environment, revisions);
  requireValue(Array.isArray(r.retiredExecutors), 'retiredExecutors must be a list');
  const retiredExecutors = r.retiredExecutors.map((value, index) => {
    const retired = record(value, `retiredExecutors[${index}]`);
    return {
      plainWithdrawalExecutor: stringField(retired.plainWithdrawalExecutor,
        `retiredExecutors[${index}].plainWithdrawalExecutor`, address),
      withdrawalSubsidy: retired.withdrawalSubsidy === null ? null :
        stringField(retired.withdrawalSubsidy, `retiredExecutors[${index}].withdrawalSubsidy`, address),
      revision: parseCatalogRef(retired.revision, facts.environment, revisions),
    };
  });
  requireValue(previous !== null || retiredExecutors.length === 0, 'a first core revision retires no executor');
  requireValue(retiredExecutors.every(retired =>
    retired.plainWithdrawalExecutor.toLowerCase() !== facts.plainWithdrawalExecutor.toLowerCase()),
  'the current withdrawal executor is listed as retired');
  return { ...facts, anchorSha256, previous, retiredExecutors };
}

function prefix(receipt: Pick<CoreFacts, 'environment' | 'bridgeId'>): string {
  return `${catalogPath(receipt.environment, `deployments/bridge/${receipt.bridgeId}`)}/`;
}

function validateRef(ref: CatalogRef, receipt: CoreReceipt): void {
  requireValue(ref.path === `${prefix(receipt)}${ref.sha256}.json`, 'core receipt catalog path disagrees with its content');
}

// Fails unless both references are revisions of one bridge, whichever periphery each names. Units that use only the
// Portal pin the revision they were built with and are compared this way; the relayer pins the current one exactly.
export function requireSameBridge(fetch: (ref: CatalogRef) => unknown, a: CatalogRef, b: CatalogRef,
  message: string): void {
  if (a.path === b.path && a.sha256 === b.sha256) return;
  const [first, second] = [a, b].map(ref => {
    const receipt = parseCoreReceipt(fetch(ref));
    validateRef(ref, receipt);
    return receipt;
  });
  requireValue(first!.bridgeId === second!.bridgeId && first!.anchorSha256 === second!.anchorSha256, message);
}

function readRef(bucket: string, ref: CatalogRef): { receipt: CoreReceipt; raw: Json; bytes: Buffer } {
  const bytes = fetchCatalogBytes(bucket, ref);
  const raw = record(parseJson(bytes, 'core receipt'), 'core receipt');
  const receipt = parseCoreReceipt(raw);
  validateRef(ref, receipt);
  const target = record(parseJson(fetchCatalogBytes(bucket, receipt.target), 'remote target'), 'remote target');
  requireValue(target.environment === receipt.environment &&
    `brg-${receipt.environment}-${target.id}` === receipt.bridgeId &&
    target.chainId === receipt.l1ChainId &&
    String(target.genesisHash).toLowerCase() === receipt.l1GenesisHash.toLowerCase() &&
    target.rollupVersion === receipt.rollupVersion &&
    String(target.rollup).toLowerCase() === receipt.rollup.toLowerCase(),
  'remote target differs from core receipt');
  return { receipt, raw, bytes };
}

export type CoreCurrent = CatalogPointer & { raw: Json; receipt: CoreReceipt };

// The revision a bridge's `current.json` names; undefined before its first core run publishes.
export function readCoreCurrent(bucket: string, environment: string, bridgeId: string): CoreCurrent | undefined {
  const revisions = `deployments/bridge/${bridgeId}/`;
  const pointer = readCatalogPointer(bucket, environment, `${revisions}current.json`, revisions);
  if (!pointer) return undefined;
  const { receipt, raw } = readRef(bucket, pointer.ref);
  requireValue(receipt.bridgeId === bridgeId, 'core current pointer names another bridge');
  return { ...pointer, raw, receipt };
}

function requireIgnoredOutput(file: string): string {
  const resolved = path.resolve(file);
  requireValue(resolved.startsWith(`${root}${path.sep}`), 'core receipt output must be inside the repository');
  const ignored = run('git', ['check-ignore', '-q', '--', resolved], { allowFailure: true });
  requireValue(ignored.status === 0, 'core receipt output must be in a gitignored directory');
  return resolved;
}

// Publishes the bridge's first core revision, or a new one when only the periphery changed. A rerun that verifies
// the current facts again publishes nothing and prints the current reference.
export async function publishCoreReceipt(args: string[]): Promise<void> {
  const [file, bucket, ...extra] = args;
  requireValue(file && bucket && extra.length === 0, 'usage: publish_core_receipt CORE_JSON RELEASES_BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const environment = deployEnvironment().name;
  const sourceCommit = cleanCommit();
  const raw = record(parseJson(readFileSync(requireIgnoredOutput(file)), 'core receipt'), 'core receipt');
  const facts = parseCoreFacts(raw);
  requireValue(facts.environment === environment, 'core receipt environment differs from TARGET_ENVIRONMENT');
  requireValue(facts.sourceCommit === sourceCommit, 'core receipt source commit differs from clean HEAD');
  requireValue(facts.workspace === `${facts.environment}__${facts.bridgeId}`, 'core workspace differs from bridge identity');
  const remoteTarget = fetchCatalogBytes(bucket, facts.target);
  requireValue(remoteTarget.equals(readFileSync(path.join(root, 'deployments/targets', `${facts.bridgeId}.json`))),
    'remote target differs from checked-in target');
  const target = record(parseJson(remoteTarget, 'target'), 'target');
  requireValue(target.environment === facts.environment && `brg-${facts.environment}-${target.id}` === facts.bridgeId &&
    target.chainId === facts.l1ChainId && target.genesisHash === facts.l1GenesisHash &&
    target.rollupVersion === facts.rollupVersion && String(target.rollup).toLowerCase() === facts.rollup.toLowerCase(),
    'target identity differs from core receipt');
  const current = readCoreCurrent(bucket, environment, facts.bridgeId);
  let revision: Json;
  if (!current) {
    revision = { ...raw, anchorSha256: coreAnchorSha256(facts), previous: null, retiredExecutors: [] };
  } else {
    const stored = current.receipt;
    for (const field of fixedFields) {
      if (field === 'l2Artifact') continue;
      requireValue(canonical(facts[field]) === canonical(stored[field]),
        `${field} is fixed for ${facts.bridgeId}; a new value needs a new bridge ID`);
    }
    // A rebuild can change the artifact's bytes without changing the token class; the first artifact stays pinned.
    requireValue(facts.l2Artifact.classId.toLowerCase() === stored.l2Artifact.classId.toLowerCase(),
      `l2Artifact is fixed for ${facts.bridgeId}; a new token class needs a new bridge ID`);
    const periphery = (receipt: CoreFacts) => canonical(peripheryFields.map(field => [field, receipt[field]]));
    if (periphery(facts) === periphery(stored)) {
      console.log(JSON.stringify(current.ref, null, 2));
      return;
    }
    const retired = facts.plainWithdrawalExecutor.toLowerCase() === stored.plainWithdrawalExecutor.toLowerCase() ? [] :
      [{ plainWithdrawalExecutor: stored.plainWithdrawalExecutor, withdrawalSubsidy: stored.withdrawalSubsidy,
        revision: current.ref }];
    revision = {
      ...current.raw,
      ...Object.fromEntries(peripheryFields.map(field => [field, raw[field]])),
      sourceCommit,
      previous: current.ref,
      retiredExecutors: [...stored.retiredExecutors, ...retired].filter(executor =>
        executor.plainWithdrawalExecutor.toLowerCase() !== facts.plainWithdrawalExecutor.toLowerCase()),
    };
  }
  parseCoreReceipt(revision);
  const ref = publishCatalogJson(bucket, environment, `deployments/bridge/${facts.bridgeId}`, revision);
  // The pointer write fails if another run moved it since it was read; the unreferenced revision is then inert.
  writeCatalogPointer(bucket, environment, `deployments/bridge/${facts.bridgeId}/current.json`, ref, current);
  readRef(bucket, ref);
  console.log(JSON.stringify(ref, null, 2));
}

// Writes the bridge's current revision as current-core-ref.json and current-core.json, or neither before its first.
export function writeCoreCurrent(args: string[]): void {
  const [bucket, bridgeId, directory, ...extra] = args;
  requireValue(bucket && bridgeId && directory && extra.length === 0, 'usage: core_current BUCKET BRIDGE_ID OUT_DIR');
  const environment = deployEnvironment().name;
  requireValue(label.test(bridgeId) && bridgeId.startsWith(`brg-${environment}-`), 'invalid bridge ID');
  const refFile = requireIgnoredOutput(path.join(directory, 'current-core-ref.json'));
  const receiptFile = requireIgnoredOutput(path.join(directory, 'current-core.json'));
  rmSync(refFile, { force: true });
  rmSync(receiptFile, { force: true });
  const current = readCoreCurrent(bucket, environment, bridgeId);
  if (!current) {
    console.log(`${bridgeId} has no core revision yet`);
    return;
  }
  mkdirSync(path.dirname(refFile), { recursive: true });
  writeFileSync(refFile, `${JSON.stringify(current.ref, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(receiptFile, `${JSON.stringify(current.raw, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(current.ref, null, 2));
}

const fixedResources = ['external:registry', 'external:underlying', 'contract:certManager', 'contract:nitroValidator',
  'contract:fpcFunder', 'contract:oxidePortal', 'contract:frozenNotesRelations', 'contract:frozenNotesVerifier',
  'contract:frozenDepositRelations', 'contract:frozenDepositVerifier', 'contract:unprocessedDepositRelations',
  'contract:unprocessedDepositVerifier'];
const peripheryResources = ['contract:plainWithdrawalExecutor', 'contract:proverSubsidy', 'contract:withdrawalSubsidy',
  'external:withdrawalPriceFeed'];

// Run between plan and apply once a bridge has a core revision: the Portal and everything constructed into it are
// reused, and only periphery contracts may deploy.
export function checkCorePlan(args: string[]): void {
  const [planFile, portal, ...extra] = args;
  requireValue(planFile && portal && extra.length === 0, 'usage: check_core_plan PLAN_JSON CURRENT_PORTAL');
  stringField(portal, 'current Portal', address);
  const plan = record(parseJson(readFileSync(planFile), 'core plan'), 'core plan');
  requireValue(Array.isArray(plan.resources), 'core plan has no resources');
  const resources = new Map(plan.resources.map(value => {
    const resource = record(value, 'core plan resource');
    return [stringField(resource.id, 'core plan resource ID'), resource];
  }));
  for (const [id, resource] of resources) {
    if (fixedResources.includes(id)) {
      requireValue(resource.action === 'reuse', `${id} would ${String(resource.action)}; the Portal and its ` +
        'constructor inputs are fixed for this bridge, so changing them needs a new bridge ID');
    } else {
      requireValue(peripheryResources.includes(id), `unknown core resource ${id}`);
      requireValue(resource.action === 'reuse' || resource.action === 'deploy',
        `${id} would ${String(resource.action)}`);
    }
  }
  for (const id of fixedResources) requireValue(resources.has(id), `core plan has no ${id}`);
  requireValue(String(resources.get('contract:oxidePortal')!.address).toLowerCase() === portal.toLowerCase(),
    'core plan reuses another Portal than the current core revision');
  const deploying = [...resources].filter(([, resource]) => resource.action === 'deploy').map(([id]) => id);
  console.log(`Core plan keeps ${portal}; deploying ${deploying.join(', ') || 'nothing'}`);
}

export async function fetchCoreReceipt(args: string[]): Promise<void> {
  const [referenceFile, outputFile, expectedBucket, ...extra] = args;
  requireValue(referenceFile && outputFile && expectedBucket && extra.length === 0,
    'usage: fetch_core_receipt REF_JSON OUTPUT_JSON RELEASES_BUCKET');
  const ref = parseCatalogRef(parseJson(readFileSync(referenceFile), 'core receipt reference'),
    deployEnvironment().name, 'deployments/bridge/');
  const { bytes } = readRef(expectedBucket, ref);
  const destination = requireIgnoredOutput(outputFile);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
}
