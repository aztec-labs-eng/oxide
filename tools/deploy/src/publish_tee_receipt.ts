import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { cleanCommit, hex64, parseJson, record, requireValue, run, stringField } from './lib/commands.js';
import { bucketPattern, parseObjectRef } from './release_schema.js';
import { awsJson, downloadAndHash } from './s3.js';

export async function publishTeeReceipt(args: string[]): Promise<void> {
  const [file, bucket, ...extra] = args;
  requireValue(file && bucket && extra.length === 0, 'usage: publish_tee_receipt RECEIPT_FILE RELEASES_BUCKET');
  requireValue(bucketPattern.test(bucket), 'invalid releases bucket');
  const region = process.env.AWS_REGION ?? 'eu-west-2';
  requireValue(region === 'eu-west-2', 'the first fleet is scoped to eu-west-2');

  const bytes = readFileSync(file);
  const receipt = record(parseJson(bytes, 'TEE release receipt'), 'TEE release receipt');
  requireValue(receipt.schemaVersion === 3, 'TEE release receipt needs pinned core deployment facts');
  const environment = stringField(receipt.environment, 'environment', /^[a-z][a-z0-9-]*[a-z0-9]$/);
  const enclaveId = stringField(receipt.enclaveId, 'enclaveId', /^enc-[a-z0-9-]{1,27}$/);
  requireValue(enclaveId.startsWith(`enc-${environment}-`), 'enclave ID differs from environment');
  requireValue(receipt.sourceCommit === cleanCommit(), 'receipt source differs from clean checkout');
  const coreRef = parseObjectRef(receipt.coreReceipt, 'core receipt reference');
  requireValue(coreRef.bucket === bucket, 'core receipt belongs in the selected releases bucket');
  const coreBytes = await downloadAndHash(region, coreRef, true);
  requireValue(coreBytes.sha256 === coreRef.sha256, 'core receipt differs from its pinned SHA256');
  const core = record(parseJson(coreBytes.bytes!, 'core receipt'), 'core receipt');
  requireValue(core.schemaVersion === 2 && core.stage === 'core' && core.environment === environment,
    'TEE release needs a matching core receipt');
  requireValue(isDeepStrictEqual(receipt.portalDeployment, core.portalDeployment) &&
    isDeepStrictEqual(receipt.l2Artifact, core.l2Artifact),
  'TEE release Portal proof or L2 artifact differs from its pinned core receipt');
  const approval = record(receipt.approvalSimulation, 'approval simulation');
  const proof = record(receipt.portalDeployment, 'Portal deployment proof');
  requireValue(typeof core.portal === 'string' && typeof approval.portal === 'string' &&
    core.portal.toLowerCase() === approval.portal.toLowerCase() &&
    typeof proof.codeHash === 'string' && typeof approval.portalCodeHash === 'string' &&
    proof.codeHash.toLowerCase() === approval.portalCodeHash.toLowerCase(),
  'Portal approval simulation differs from core deployment proof');
  const lock = record(receipt.lock, 'receipt lock');
  const lockRef = parseObjectRef(lock.s3, 'receipt lock reference');
  requireValue(lockRef.bucket === bucket && lockRef.sha256 === stringField(lock.sha256, 'lock SHA256', hex64),
    'receipt lock reference disagrees with its hash or bucket');
  requireValue(lockRef.key === `deployments/${environment}/enclave/${enclaveId}/locks/${lockRef.sha256}.json`,
    'receipt lock path disagrees with enclave ID');
  requireValue((await downloadAndHash(region, lockRef)).sha256 === lockRef.sha256,
    'published lock bytes differ from receipt');

  const digest = createHash('sha256').update(bytes).digest();
  const sha256 = digest.toString('hex');
  const key = `deployments/${environment}/enclave/${enclaveId}/receipts/${sha256}.json`;
  const checksum = digest.toString('base64');
  const attempted = run('aws', ['s3api', 'put-object', '--bucket', bucket, '--key', key,
    '--body', file, '--content-type', 'application/json', '--checksum-sha256', checksum,
    '--if-none-match', '*', '--region', region, '--no-cli-pager'], { allowFailure: true });
  if (attempted.error) throw attempted.error;
  if (attempted.status !== 0 && !/PreconditionFailed|412/.test(attempted.stderr)) {
    throw new Error(attempted.stderr.trim());
  }
  const head = awsJson(region, ['head-object', '--bucket', bucket, '--key', key, '--checksum-mode', 'ENABLED']);
  const versionId = stringField(head.VersionId, 'receipt VersionId', /^\S+$/);
  requireValue(versionId !== 'null' && head.ChecksumSHA256 === checksum, 'stored receipt checksum or version is invalid');
  const ref = { bucket, key, versionId, sha256 };
  requireValue((await downloadAndHash(region, ref)).sha256 === sha256, 'stored receipt bytes differ from local bytes');
  console.log(JSON.stringify(ref, null, 2));
}
