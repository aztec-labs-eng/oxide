import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { cleanCommit, hex64, parseJson, requireValue, stringField } from './lib/commands.js';
import { bucketPattern, keyPattern, parseBundleReceipt, parseManifest } from './release_schema.js';
import { awsJson, downloadAndHash } from './s3.js';
import { publishLockFile } from './publish_tee_lock.js';

function parseS3Uri(uri: string): { bucket: string; key: string } {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  requireValue(match && bucketPattern.test(match[1] ?? '') && keyPattern.test(match[2] ?? ''), 'expected s3://bucket/key URI');
  return { bucket: match[1]!, key: match[2]! };
}

export async function prepareLock(args: string[]): Promise<void> {
  const { values } = parseArgs({ args, options: {
    'enclave-id': { type: 'string' },
    environment: { type: 'string' },
    'manifest-uri': { type: 'string' },
    'manifest-version-id': { type: 'string' },
    'expected-manifest-sha256': { type: 'string' },
    'bundle-receipt': { type: 'string' },
    'ami-id': { type: 'string' },
    region: { type: 'string', default: 'eu-west-2' },
    output: { type: 'string' },
    'publish-lock': { type: 'boolean', default: false },
    'lock-bucket': { type: 'string' },
  }, allowPositionals: false });
  const environment = stringField(values.environment, 'environment', /^[a-z][a-z0-9-]*[a-z0-9]$/);
  const enclaveId = stringField(values['enclave-id'], 'enclave ID', /^enc-[a-z0-9-]{1,27}$/);
  requireValue(enclaveId.startsWith(`enc-${environment}-`), 'enclave ID differs from environment');
  const amiId = stringField(values['ami-id'], 'AMI ID', /^ami-[a-fA-F0-9]+$/);
  requireValue(values.region === 'eu-west-2', 'the first fleet is scoped to eu-west-2');
  const receiptPath = stringField(values['bundle-receipt'], '--bundle-receipt');
  const output = stringField(values.output, '--output');
  const expectedManifestSha256 = stringField(values['expected-manifest-sha256'],
    '--expected-manifest-sha256', hex64);
  const sourceCommit = cleanCommit();
  requireValue(values['publish-lock'] || values['lock-bucket'] === undefined,
    '--lock-bucket requires --publish-lock');
  const { bucket, key } = parseS3Uri(values['manifest-uri'] ?? '');
  const versionId = values['manifest-version-id'] ?? awsJson(values.region, ['head-object', '--bucket', bucket, '--key', key]).VersionId;
  requireValue(typeof versionId === 'string' && /^\S+$/.test(versionId) && versionId !== 'null', 'manifest bucket must have versioning enabled');
  const manifestRef = { bucket, key, versionId };
  const manifestDownload = await downloadAndHash(values.region, manifestRef, true);
  requireValue(manifestDownload.sha256 === expectedManifestSha256, 'published manifest differs from expected SHA256');
  const manifest = parseManifest(parseJson(manifestDownload.bytes!, 'release.json'), key);
  requireValue(manifest.sourceCommit === sourceCommit, 'release.json source commit differs from HEAD');
  const receipt = parseBundleReceipt(parseJson(readFileSync(receiptPath), 'bundle receipt'));
  requireValue(receipt.sourceCommit === manifest.sourceCommit, 'bundle receipt source commit differs from release.json');
  for (const [name, ref] of Object.entries({ hostRuntimeBundle: receipt.hostRuntimeBundle, proxyBundle: receipt.proxyBundle })) {
    const downloaded = await downloadAndHash(values.region, ref);
    requireValue(downloaded.sha256 === ref.sha256, `${name} S3 bytes differ from the publication receipt`);
  }
  const objects = [manifestRef, receipt.hostRuntimeBundle, receipt.proxyBundle].map(ref => `${ref.bucket}/${ref.key}`);
  requireValue(new Set(objects).size === 3, 'manifest and bundles must use distinct S3 objects');
  const lock = { schemaVersion: 2, environment, enclaveId,
    manifest: { ...manifestRef, sha256: manifestDownload.sha256 },
    hostRuntimeBundle: receipt.hostRuntimeBundle, proxyBundle: receipt.proxyBundle, amiId };
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(lock, null, 2)}\n`, { flag: 'wx' });
  if (values['publish-lock']) {
    const lockBucket = values['lock-bucket'] ?? bucket;
    const ref = await publishLockFile(output, lockBucket, values.region);
    console.error(`Wrote and published TEE release lock ${output}`);
    console.log(JSON.stringify(ref, null, 2));
  } else {
    console.log(`Wrote candidate lock ${output}; review it before publication or deployment.`);
  }
}
