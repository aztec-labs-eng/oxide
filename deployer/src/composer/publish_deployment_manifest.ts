import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { parseUnitId } from '../lib/unit_id.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import { type DeploymentType, type Entry, entryUnit } from './compose_deployment.js';

export type PublicRelease = Entry & { label: string };
type PublicObject = { value: unknown; etag: string };

const releaseLabel = /^v[1-9][0-9]*$/;
const categoryByType: Record<DeploymentType, string> = {
  'oxide-full': '',
  'oxide-bridge': 'bridges',
  'oxide-relayed': 'relayed-bridges',
};

export function publicReleasePrefix(label: string, environment: string, type: DeploymentType): string {
  requireValue(releaseLabel.test(label), 'release label must be vN, with N a positive integer');
  const category = categoryByType[type];
  requireValue(category !== undefined, 'unknown deployment type');
  return `manifest/${label}/${environment}${category ? `/${category}` : ''}`;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function upsertRelease(value: unknown, release: PublicRelease): PublicRelease[] {
  requireValue(Array.isArray(value), 'public releases must be an array');
  const seen = new Set<string>();
  const releases = value.map((item, index) => {
    const entry = record(item, `public releases[${index}]`) as PublicRelease;
    requireValue(entry.label === release.label, `public releases[${index}] has another label`);
    const id = parseUnitId('entry', entry.deploymentId);
    requireValue(!seen.has(id), `public releases has duplicate deployment ${id}`);
    seen.add(id);
    return entry;
  });
  const index = releases.findIndex(entry => entry.deploymentId === release.deploymentId);
  if (index === -1) releases.push(release);
  else releases[index] = release;
  return releases.sort((a, b) => a.deploymentId.localeCompare(b.deploymentId, undefined, { numeric: true }));
}

function readPublic(bucket: string, key: string, region: string, file: string): PublicObject | undefined {
  const result = run(
    'aws',
    [
      's3api',
      'get-object',
      '--bucket',
      bucket,
      '--key',
      key,
      '--region',
      region,
      '--output',
      'json',
      '--no-cli-pager',
      file,
    ],
    { allowFailure: true },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    requireValue(/NoSuchKey|Not Found|404/.test(result.stderr), `cannot read ${key}: ${result.stderr}`);
    return undefined;
  }
  const response = record(parseJson(result.stdout, `${key} S3 response`), `${key} S3 response`);
  return { value: parseJson(readFileSync(file), key), etag: stringField(response.ETag, `${key} ETag`) };
}

function writePublic(
  bucket: string,
  key: string,
  region: string,
  value: unknown,
  previous: PublicObject | undefined,
  file: string,
): void {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  writeFileSync(file, bytes, { mode: 0o600 });
  const checksum = createHash('sha256').update(bytes).digest('base64');
  run('aws', [
    's3api',
    'put-object',
    '--bucket',
    bucket,
    '--key',
    key,
    '--body',
    file,
    '--content-type',
    'application/json',
    '--cache-control',
    'no-cache, max-age=0',
    '--checksum-sha256',
    checksum,
    ...(previous ? ['--if-match', previous.etag] : ['--if-none-match', '*']),
    '--region',
    region,
    '--no-cli-pager',
  ]);
}

export function publishDeploymentManifest(args: string[]): void {
  const [deploymentId, label, bucket, environment, ...extra] = args;
  requireValue(
    deploymentId && label && bucket && environment && extra.length === 0,
    'usage: publish_deployment_manifest DEPLOYMENT_ID LABEL BUCKET ENVIRONMENT',
  );
  parseUnitId('entry', deploymentId);
  const site = deployEnvironment();
  requireValue(environment === site.name, 'release environment differs from TARGET_ENVIRONMENT');
  const currentEntry = readCurrent(s3Store(bucket, environment), entryUnit, deploymentId);
  requireValue(currentEntry, `${deploymentId} has no composed entry`);
  const release: PublicRelease = { label, ...currentEntry.record.entry };
  const prefix = publicReleasePrefix(label, environment, release.deploymentType);
  const releasesKey = `${prefix}/releases.json`;
  const currentKey = `${prefix}/current.json`;
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-public-release-'));
  try {
    const releasesBefore = readPublic(bucket, releasesKey, site.region, path.join(temporary, 'releases-before'));
    const currentBefore = readPublic(bucket, currentKey, site.region, path.join(temporary, 'current-before'));
    const releases = upsertRelease(releasesBefore?.value ?? [], release);
    let changed = false;
    if (!same(releasesBefore?.value, releases)) {
      writePublic(bucket, releasesKey, site.region, releases, releasesBefore, path.join(temporary, 'releases-next'));
      requireValue(
        same(readPublic(bucket, releasesKey, site.region, path.join(temporary, 'releases-check'))?.value, releases),
        'public releases readback differs',
      );
      changed = true;
    }
    // Current is the selection marker. S3 replaces each object atomically, but the two keys are not a transaction.
    if (!same(currentBefore?.value, release)) {
      writePublic(bucket, currentKey, site.region, release, currentBefore, path.join(temporary, 'current-next'));
      requireValue(
        same(readPublic(bucket, currentKey, site.region, path.join(temporary, 'current-check'))?.value, release),
        'public current readback differs',
      );
      changed = true;
    }
    const publicPath = prefix.slice('manifest/'.length);
    console.log(`${changed ? 'Published' : 'Unchanged'}: https://${site.domain}/${publicPath}/releases.json`);
    console.log(`Current: https://${site.domain}/${publicPath}/current.json`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
