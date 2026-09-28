import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cleanCommit, parseJson, requireValue, run, stringField } from './lib/commands.js';
import { bucketPattern, parseManifest, parseReleaseLock, type ObjectRef } from './release_schema.js';
import { awsJson, downloadAndHash } from './s3.js';

export async function publishLockFile(file: string, bucket: string, region: string): Promise<ObjectRef> {
  requireValue(bucketPattern.test(bucket), 'invalid lock bucket');
  requireValue(region === 'eu-west-2', 'the first fleet is scoped to eu-west-2');
  const bytes = readFileSync(file);
  const lock = parseReleaseLock(parseJson(bytes, 'TEE release lock'));
  const sourceCommit = cleanCommit();
  const refs = [lock.manifest, lock.hostRuntimeBundle, lock.proxyBundle];
  requireValue(new Set(refs.map(ref => `${ref.bucket}/${ref.key}`)).size === refs.length,
    'manifest and bundles must use distinct S3 objects');
  for (const [name, ref] of Object.entries({ manifest: lock.manifest,
    hostRuntimeBundle: lock.hostRuntimeBundle, proxyBundle: lock.proxyBundle })) {
    const downloaded = await downloadAndHash(region, ref, name === 'manifest');
    requireValue(downloaded.sha256 === ref.sha256, `${name} S3 bytes differ from the lock`);
    if (name === 'manifest') {
      const manifest = parseManifest(parseJson(downloaded.bytes!, 'release.json'), ref.key);
      requireValue(manifest.sourceCommit === sourceCommit, 'release.json source commit differs from HEAD');
    }
  }

  const digest = createHash('sha256').update(bytes).digest();
  const sha256 = digest.toString('hex');
  const checksum = digest.toString('base64');
  const key = `deployments/${lock.environment}/enclave/${lock.enclaveId}/locks/${sha256}.json`;
  const attempted = run('aws', ['s3api', 'put-object', '--bucket', bucket, '--key', key,
    '--body', file, '--content-type', 'application/json', '--checksum-sha256', checksum,
    '--if-none-match', '*', '--region', region, '--no-cli-pager'], { allowFailure: true });
  if (attempted.error) throw attempted.error;
  if (attempted.status !== 0 && !/PreconditionFailed|412/.test(attempted.stderr)) {
    throw new Error(attempted.stderr.trim());
  }
  const head = awsJson(region, ['head-object', '--bucket', bucket, '--key', key, '--checksum-mode', 'ENABLED']);
  const versionId = stringField(head.VersionId, 'lock VersionId', /^\S+$/);
  requireValue(versionId !== 'null', 'lock bucket must have versioning enabled');
  requireValue(head.ChecksumSHA256 === checksum, 'stored lock checksum differs from local bytes');
  const ref = { bucket, key, versionId, sha256 };
  requireValue((await downloadAndHash(region, ref)).sha256 === sha256, 'stored lock bytes differ from local bytes');
  return ref;
}

export async function publishTeeLock(args: string[]): Promise<void> {
  const [file, bucket, ...extra] = args;
  requireValue(file && bucket && extra.length === 0, 'usage: publish_tee_lock LOCK_FILE BUCKET');
  const ref = await publishLockFile(file, bucket, process.env.AWS_REGION ?? 'eu-west-2');
  console.log(JSON.stringify(ref, null, 2));
}
