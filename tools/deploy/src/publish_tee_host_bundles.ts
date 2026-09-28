import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildHostBundle } from './build_tee_host_bundle.js';
import { cleanCommit, requireValue, run, stringField } from './lib/commands.js';
import { bucketPattern, type ObjectRef } from './release_schema.js';
import { awsJson } from './s3.js';

function publish(region: string, bucket: string, label: string, file: string, filename: string): ObjectRef {
  const bytes = readFileSync(file);
  const digest = createHash('sha256').update(bytes).digest();
  const sha256 = digest.toString('hex');
  const checksum = digest.toString('base64');
  const key = `artifacts/tee-host/${label}/${sha256}/${filename}`;
  const attempted = run('aws', ['s3api', 'put-object', '--bucket', bucket, '--key', key,
    '--body', file, '--checksum-sha256', checksum, '--if-none-match', '*', '--region', region, '--no-cli-pager'], { allowFailure: true });
  if (attempted.error) throw attempted.error;
  if (attempted.status !== 0 && !/PreconditionFailed|412/.test(attempted.stderr)) {
    throw new Error(attempted.stderr.trim());
  }
  const head = awsJson(region, ['head-object', '--bucket', bucket, '--key', key, '--checksum-mode', 'ENABLED']);
  const versionId = stringField(head.VersionId, `${label} VersionId`, /^\S+$/);
  requireValue(versionId !== 'null', `${label}: bucket versioning must be enabled`);
  requireValue(head.ChecksumSHA256 === checksum, `${label}: stored S3 checksum differs from local bytes`);
  return { bucket, key, versionId, sha256 };
}

export async function publishHostBundles(args: string[]): Promise<void> {
  const [bucket, hostFile, proxyFile, ...extra] = args;
  requireValue(bucket && hostFile && proxyFile && extra.length === 0, 'usage: publish_tee_host_bundles BUCKET HOST_BUNDLE PROXY_BUNDLE');
  requireValue(bucketPattern.test(bucket), 'invalid S3 bucket');
  const region = process.env.AWS_REGION ?? 'eu-west-2';
  const sourceCommit = cleanCommit();
  const staging = mkdtempSync(path.join(os.tmpdir(), 'oxide-tee-publish-'));
  try {
    const rebuiltHost = path.join(staging, 'host-runtime.tar.gz');
    const rebuiltProxy = path.join(staging, 'proxy.bundle');
    await buildHostBundle([rebuiltHost]);
    run('node', ['tools/deploy/dist/cli.js', 'build_tee_proxy_bundle', rebuiltProxy], { inherit: true });
    for (const [expected, rebuilt] of [[hostFile, rebuiltHost], [proxyFile, rebuiltProxy]] as const) {
      const expectedHash = createHash('sha256').update(readFileSync(expected)).digest('hex');
      const rebuiltHash = createHash('sha256').update(readFileSync(rebuilt)).digest('hex');
      requireValue(expectedHash === rebuiltHash, `${expected} differs from a fresh build of the committed source`);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const hostRuntimeBundle = publish(region, bucket, 'runtime', hostFile, 'host-runtime.tar.gz');
  const proxyBundle = publish(region, bucket, 'proxy', proxyFile, 'proxy.bundle');
  console.log(JSON.stringify({ sourceCommit, hostRuntimeBundle, proxyBundle }, null, 2));
}
