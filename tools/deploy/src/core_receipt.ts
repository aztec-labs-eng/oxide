import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { catalogPath, fetchCatalogBytes, parseCatalogRef, publishCatalogBytes, type CatalogRef } from './catalog.js';
import { cleanCommit, hex40, hex64, parseJson, record, requireValue, root, run, stringField } from './lib/commands.js';
import { bucketPattern } from './release_schema.js';
import { awsJson } from './s3.js';

const label = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

export type CoreReceipt = {
  schemaVersion: 3;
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
  portalDeployment: { blockNumber: string; transactionHash: string; blockHash: string; codeHash: string };
  l2Artifact: CatalogRef & { classId: string };
};

export function parseCoreReceipt(value: unknown): CoreReceipt {
  const r = record(value, 'core receipt');
  requireValue(r.schemaVersion === 3 && r.stage === 'core', 'unsupported core receipt schema or stage');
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
  const proof = record(r.portalDeployment, 'portalDeployment');
  const portalDeployment = {
    blockNumber: stringField(proof.blockNumber, 'portalDeployment.blockNumber', /^[1-9][0-9]*$/),
    transactionHash: stringField(proof.transactionHash, 'portalDeployment.transactionHash', bytes32),
    blockHash: stringField(proof.blockHash, 'portalDeployment.blockHash', bytes32),
    codeHash: stringField(proof.codeHash, 'portalDeployment.codeHash', bytes32),
  };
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
  return {
    schemaVersion: 3,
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
    portalDeployment,
    l2Artifact: { ...artifactRef, classId },
  };
}

function prefix(receipt: Pick<CoreReceipt, 'environment' | 'bridgeId'>): string {
  return `${catalogPath(receipt.environment, `deployments/bridge/${receipt.bridgeId}`)}/`;
}

function coreIdentity(receipt: CoreReceipt): string {
  const { sourceCommit: _sourceCommit, ...identity } = receipt;
  return JSON.stringify(identity).toLowerCase();
}

function validateRef(ref: CatalogRef, receipt: CoreReceipt): void {
  requireValue(ref.path === `${prefix(receipt)}${ref.sha256}.json`, 'core receipt catalog path disagrees with its content');
}

function readRef(bucket: string, ref: CatalogRef): { receipt: CoreReceipt; bytes: Buffer } {
  const bytes = fetchCatalogBytes(bucket, ref);
  const receipt = parseCoreReceipt(parseJson(bytes, 'core receipt'));
  validateRef(ref, receipt);
  const target = record(parseJson(fetchCatalogBytes(bucket, receipt.target), 'remote target'), 'remote target');
  requireValue(target.environment === receipt.environment &&
    `brg-${receipt.environment}-${target.id}` === receipt.bridgeId &&
    target.chainId === receipt.l1ChainId &&
    String(target.genesisHash).toLowerCase() === receipt.l1GenesisHash.toLowerCase() &&
    target.rollupVersion === receipt.rollupVersion &&
    String(target.rollup).toLowerCase() === receipt.rollup.toLowerCase(),
  'remote target differs from core receipt');
  return { receipt, bytes };
}

function requireIgnoredOutput(file: string): string {
  const resolved = path.resolve(file);
  requireValue(resolved.startsWith(`${root}${path.sep}`), 'core receipt output must be inside the repository');
  const ignored = run('git', ['check-ignore', '-q', '--', resolved], { allowFailure: true });
  requireValue(ignored.status === 0, 'core receipt output must be in a gitignored directory');
  return resolved;
}

export async function publishCoreReceipt(args: string[]): Promise<void> {
  const [file, bucket, ...extra] = args;
  requireValue(file && bucket && extra.length === 0, 'usage: publish_core_receipt CORE_JSON RELEASES_BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const region = process.env.AWS_REGION ?? 'eu-west-2';
  requireValue(region === 'eu-west-2', 'dev releases bucket must be in eu-west-2');
  const sourceCommit = cleanCommit();
  const bytes = readFileSync(requireIgnoredOutput(file));
  const receipt = parseCoreReceipt(parseJson(bytes, 'core receipt'));
  requireValue(receipt.sourceCommit === sourceCommit, 'core receipt source commit differs from clean HEAD');
  requireValue(receipt.workspace === `${receipt.environment}__${receipt.bridgeId}`, 'core workspace differs from bridge identity');
  const remoteTarget = fetchCatalogBytes(bucket, receipt.target);
  requireValue(remoteTarget.equals(readFileSync(path.join(root, 'deployments/targets', `${receipt.bridgeId}.json`))),
    'remote target differs from checked-in target');
  const target = record(parseJson(remoteTarget, 'target'), 'target');
  requireValue(target.environment === receipt.environment && `brg-${receipt.environment}-${target.id}` === receipt.bridgeId &&
    target.chainId === receipt.l1ChainId && target.genesisHash === receipt.l1GenesisHash &&
    target.rollupVersion === receipt.rollupVersion && String(target.rollup).toLowerCase() === receipt.rollup.toLowerCase(),
    'target identity differs from core receipt');
  const base = prefix(receipt);
  const listed = awsJson(region, ['list-objects-v2', '--bucket', bucket, '--prefix', base]);
  requireValue(listed.IsTruncated !== true, 'too many core receipts under bridge prefix');
  const keys = Array.isArray(listed.Contents) ? listed.Contents.map(item => record(item, 'S3 object').Key) : [];
  const existing = keys.filter(key => typeof key === 'string' && new RegExp(`^${base}[a-f0-9]{64}\\.json$`).test(key));
  requireValue(existing.length <= 1, 'multiple core receipts exist for this bridge; select an exact reference manually');
  if (existing.length === 1) {
    const objectPath = existing[0] as string;
    const ref = parseCatalogRef({ path: objectPath, sha256: objectPath.slice(base.length, -5) }, receipt.environment);
    const { receipt: previous } = readRef(bucket, ref);
    requireValue(coreIdentity(previous) === coreIdentity(receipt), 'existing core receipt identifies different deployment facts');
    console.log(JSON.stringify(ref, null, 2));
    return;
  }
  const ref = publishCatalogBytes(bucket, base.slice(0, -1), bytes, digest => `${digest}.json`, region);
  readRef(bucket, ref);
  console.log(JSON.stringify(ref, null, 2));
}

export async function fetchCoreReceipt(args: string[]): Promise<void> {
  const [referenceFile, outputFile, expectedBucket, ...extra] = args;
  requireValue(referenceFile && outputFile && expectedBucket && extra.length === 0,
    'usage: fetch_core_receipt REF_JSON OUTPUT_JSON RELEASES_BUCKET');
  const region = process.env.AWS_REGION ?? 'eu-west-2';
  requireValue(region === 'eu-west-2', 'dev releases bucket must be in eu-west-2');
  const ref = parseCatalogRef(parseJson(readFileSync(referenceFile), 'core receipt reference'), 'dev',
    'deployments/bridge/');
  const { bytes } = readRef(expectedBucket, ref);
  const destination = requireIgnoredOutput(outputFile);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
}
