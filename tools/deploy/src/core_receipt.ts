import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { cleanCommit, hex40, hex64, parseJson, record, requireValue, root, run, stringField } from './lib/commands.js';
import { bucketPattern, parseObjectRef, type ObjectRef } from './release_schema.js';
import { awsJson, downloadAndHash } from './s3.js';

const label = /^[a-z][a-z0-9-]*[a-z0-9]$/;
const address = /^0x[a-fA-F0-9]{40}$/;
const bytes32 = /^0x[a-fA-F0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]*)$/;

type CoreReceipt = {
  schemaVersion: 1 | 2;
  stage: 'core';
  environment: string;
  bridgeId: string;
  workspace: string;
  sourceCommit: string;
  targetSha256: string;
  l1ChainId: number;
  l1GenesisHash: string;
  rollupVersion: string;
  rollup: string;
  portal: string;
  token: string;
  proverSubsidy: string;
  withdrawalSubsidy: string | null;
  withdrawalPriceFeed: string | null;
  claimFpc: { beneficiary: string; classId: string; salt: string };
  portalDeployment?: { blockNumber: string; transactionHash: string; blockHash: string; codeHash: string };
  l2Artifact?: ObjectRef & { classId: string };
};

function parseCoreReceipt(value: unknown): CoreReceipt {
  const r = record(value, 'core receipt');
  requireValue((r.schemaVersion === 1 || r.schemaVersion === 2) && r.stage === 'core',
    'unsupported core receipt schema or stage');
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
  let portalDeployment: CoreReceipt['portalDeployment'];
  let l2Artifact: CoreReceipt['l2Artifact'];
  if (r.schemaVersion === 2) {
    const proof = record(r.portalDeployment, 'portalDeployment');
    portalDeployment = {
      blockNumber: stringField(proof.blockNumber, 'portalDeployment.blockNumber', /^[1-9][0-9]*$/),
      transactionHash: stringField(proof.transactionHash, 'portalDeployment.transactionHash', bytes32),
      blockHash: stringField(proof.blockHash, 'portalDeployment.blockHash', bytes32),
      codeHash: stringField(proof.codeHash, 'portalDeployment.codeHash', bytes32),
    };
    const artifact = record(r.l2Artifact, 'l2Artifact');
    const ref = parseObjectRef(artifact, 'l2Artifact');
    requireValue(ref.key === `artifacts/l2-token/${ref.sha256}/OxideToken.json`,
      'L2 artifact key disagrees with its SHA256');
    const classId = stringField(artifact.classId, 'l2Artifact.classId', bytes32);
    requireValue(classId.toLowerCase() === stringField(l2.classId, 'l2Deployment.classId', bytes32).toLowerCase(),
      'L2 artifact class ID differs from deployed token');
    l2Artifact = { ...ref, classId };
  }
  const initialization = record(r.initialization, 'initialization');
  requireValue(initialization.action === 'initialized' || initialization.action === 'reused',
    'Portal initialization was not verified');
  requireValue(Number.isSafeInteger(r.l1ChainId) && (r.l1ChainId as number) > 0, 'invalid L1 chain ID');
  return {
    schemaVersion: r.schemaVersion as 1 | 2,
    stage: 'core',
    environment,
    bridgeId,
    workspace: stringField(r.workspace, 'workspace', /^[a-z0-9_-]+$/),
    sourceCommit: stringField(r.sourceCommit, 'sourceCommit', hex40),
    targetSha256: stringField(r.targetSha256, 'targetSha256', hex64),
    l1ChainId: r.l1ChainId as number,
    l1GenesisHash: stringField(r.l1GenesisHash, 'l1GenesisHash', bytes32),
    rollupVersion: stringField(r.rollupVersion, 'rollupVersion', decimal),
    rollup: stringField(r.rollup, 'rollup', address),
    portal,
    token,
    proverSubsidy: stringField(r.proverSubsidy, 'proverSubsidy', address),
    withdrawalSubsidy,
    withdrawalPriceFeed,
    claimFpc: {
      beneficiary: stringField(claim.beneficiary, 'claimFpc.beneficiary', bytes32),
      classId: stringField(claim.classId, 'claimFpc.classId', bytes32),
      salt: stringField(claim.salt, 'claimFpc.salt', bytes32),
    },
    ...(portalDeployment ? { portalDeployment } : {}),
    ...(l2Artifact ? { l2Artifact } : {}),
  };
}

function prefix(receipt: Pick<CoreReceipt, 'environment' | 'bridgeId'>): string {
  return `deployments/${receipt.environment}/bridge/${receipt.bridgeId}/`;
}

function coreIdentity(receipt: CoreReceipt): string {
  const { sourceCommit: _sourceCommit, ...identity } = receipt;
  return JSON.stringify(identity).toLowerCase();
}

function validateRef(ref: ObjectRef, receipt: CoreReceipt): void {
  requireValue(ref.key === `${prefix(receipt)}${ref.sha256}.json`, 'core receipt S3 key disagrees with its content');
}

async function readRef(region: string, ref: ObjectRef): Promise<{ receipt: CoreReceipt; bytes: Buffer }> {
  const downloaded = await downloadAndHash(region, ref, true);
  requireValue(downloaded.sha256 === ref.sha256, 'core receipt S3 bytes differ from reference SHA256');
  const receipt = parseCoreReceipt(parseJson(downloaded.bytes!, 'core receipt'));
  validateRef(ref, receipt);
  return { receipt, bytes: downloaded.bytes! };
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
  requireValue(receipt.schemaVersion === 2, 'new core receipts must include Portal proof and L2 artifact');
  requireValue(receipt.sourceCommit === sourceCommit, 'core receipt source commit differs from clean HEAD');
  requireValue(receipt.l2Artifact?.bucket === bucket, 'L2 artifact must use the selected releases bucket');
  requireValue(receipt.workspace === `${receipt.environment}__${receipt.bridgeId}`, 'core workspace differs from bridge identity');
  const base = prefix(receipt);
  const listed = awsJson(region, ['list-objects-v2', '--bucket', bucket, '--prefix', base]);
  requireValue(listed.IsTruncated !== true, 'too many core receipts under bridge prefix');
  const keys = Array.isArray(listed.Contents) ? listed.Contents.map(item => record(item, 'S3 object').Key) : [];
  const existing = keys.filter(key => typeof key === 'string' && new RegExp(`^${base}[a-f0-9]{64}\\.json$`).test(key));
  requireValue(existing.length <= 1, 'multiple core receipts exist for this bridge; select an exact reference manually');
  if (existing.length === 1) {
    const key = existing[0] as string;
    const head = awsJson(region, ['head-object', '--bucket', bucket, '--key', key, '--checksum-mode', 'ENABLED']);
    const ref = parseObjectRef({ bucket, key, versionId: head.VersionId, sha256: key.slice(base.length, -5) }, 'core receipt reference');
    const { receipt: previous } = await readRef(region, ref);
    requireValue(coreIdentity(previous) === coreIdentity(receipt), 'existing core receipt identifies different deployment facts');
    console.log(JSON.stringify(ref, null, 2));
    return;
  }
  const digest = createHash('sha256').update(bytes).digest();
  const sha256 = digest.toString('hex');
  const checksum = digest.toString('base64');
  const key = `${base}${sha256}.json`;
  const attempted = run('aws', ['s3api', 'put-object', '--bucket', bucket, '--key', key,
    '--body', file, '--content-type', 'application/json', '--checksum-sha256', checksum,
    '--if-none-match', '*', '--region', region, '--no-cli-pager'], { allowFailure: true });
  if (attempted.error) throw attempted.error;
  if (attempted.status !== 0 && !/PreconditionFailed|412/.test(attempted.stderr)) throw new Error(attempted.stderr.trim());
  const head = awsJson(region, ['head-object', '--bucket', bucket, '--key', key, '--checksum-mode', 'ENABLED']);
  requireValue(head.ChecksumSHA256 === checksum, 'stored core receipt checksum differs from local bytes');
  const ref = parseObjectRef({ bucket, key, versionId: head.VersionId, sha256 }, 'core receipt reference');
  await readRef(region, ref);
  console.log(JSON.stringify(ref, null, 2));
}

export async function fetchCoreReceipt(args: string[]): Promise<void> {
  const [referenceFile, outputFile, expectedBucket, ...extra] = args;
  requireValue(referenceFile && outputFile && expectedBucket && extra.length === 0,
    'usage: fetch_core_receipt REF_JSON OUTPUT_JSON RELEASES_BUCKET');
  const region = process.env.AWS_REGION ?? 'eu-west-2';
  requireValue(region === 'eu-west-2', 'dev releases bucket must be in eu-west-2');
  const ref = parseObjectRef(parseJson(readFileSync(referenceFile), 'core receipt reference'), 'core receipt reference');
  requireValue(ref.bucket === expectedBucket, 'core receipt is not in the selected releases bucket');
  const { bytes } = await readRef(region, ref);
  const destination = requireIgnoredOutput(outputFile);
  mkdirSync(path.dirname(destination), { recursive: true });
  writeFileSync(destination, bytes, { flag: 'wx', mode: 0o600 });
}
