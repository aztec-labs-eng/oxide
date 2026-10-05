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
export type PublicReleases = { schemaVersion: '4'; deployments: PublicRelease[] };
export type ReleaseBump = 'minor' | 'patch';
type PublicObject = { value: unknown; etag: string };

const majorVersionPattern = /^[1-9][0-9]*$/;
const releaseLabelPattern = /^v([1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const categoryByType: Record<DeploymentType, string> = {
  'oxide-full': '',
  'oxide-bridge': 'bridges',
  'oxide-relayed': 'relayed-bridges',
};

export function publicReleasePrefix(majorVersion: string, environment: string, type: DeploymentType): string {
  requireValue(majorVersionPattern.test(majorVersion), 'major version must be a positive integer');
  const category = categoryByType[type];
  requireValue(category !== undefined, 'unknown deployment type');
  return `manifest/v${majorVersion}/${environment}${category ? `/${category}` : ''}`;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function upsertRelease(
  value: unknown,
  entry: Entry,
  majorVersion: string,
  bump: ReleaseBump = 'patch',
): { releases: PublicReleases; release: PublicRelease } {
  requireValue(majorVersionPattern.test(majorVersion), 'major version must be a positive integer');
  requireValue(bump === 'minor' || bump === 'patch', 'release bump must be minor or patch');
  // Accept older arrays and unversioned objects, then write the v4 envelope.
  const document: Record<string, unknown> = Array.isArray(value) ? { deployments: value } : record(value, 'public releases');
  requireValue(
    document.schemaVersion === undefined || document.schemaVersion === '4',
    'public releases has unsupported schemaVersion',
  );
  const deployments = document.deployments;
  requireValue(Array.isArray(deployments), 'public releases.deployments must be an array');
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  let latest: { minor: bigint; patch: bigint } | undefined;
  const releases = deployments.map((item, index) => {
    const stored = record(item, `public releases.deployments[${index}]`) as PublicRelease;
    const id = parseUnitId('entry', stored.deploymentId);
    requireValue(!seenIds.has(id), `public releases has duplicate deployment ${id}`);
    seenIds.add(id);
    // The original vX label represents the first vX.0.0 release during migration.
    const label = stored.label === `v${majorVersion}` ? `v${majorVersion}.0.0` : stored.label;
    const parts = typeof label === 'string' ? releaseLabelPattern.exec(label) : null;
    requireValue(parts && parts[1] === majorVersion, `public releases.deployments[${index}] has invalid label`);
    requireValue(!seenLabels.has(label), `public releases has duplicate label ${label}`);
    seenLabels.add(label);
    const version = { minor: BigInt(parts[2]!), patch: BigInt(parts[3]!) };
    if (!latest || version.minor > latest.minor || (version.minor === latest.minor && version.patch > latest.patch)) {
      latest = version;
    }
    return { ...stored, label };
  });
  const index = releases.findIndex(release => release.deploymentId === entry.deploymentId);
  let label: string;
  if (index !== -1) label = releases[index]!.label;
  else if (!latest) label = `v${majorVersion}.0.0`;
  else if (bump === 'minor') label = `v${majorVersion}.${latest.minor + 1n}.0`;
  else label = `v${majorVersion}.${latest.minor}.${latest.patch + 1n}`;
  const release: PublicRelease = { ...entry, label };
  if (index === -1) releases.push(release);
  else releases[index] = release;
  return {
    releases: {
      schemaVersion: '4',
      deployments: releases.sort((a, b) => a.deploymentId.localeCompare(b.deploymentId, undefined, { numeric: true })),
    },
    release,
  };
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
  const [deploymentId, majorVersion, bucket, environment, ...extra] = args;
  requireValue(
    deploymentId && majorVersion && bucket && environment && extra.length <= 2 &&
      (extra.length === 0 || (extra[0] === '--bump' && extra.length === 2)),
    'usage: publish_deployment_manifest DEPLOYMENT_ID MAJOR_VERSION BUCKET ENVIRONMENT [--bump minor|patch]',
  );
  const bump = (extra[1] ?? 'patch') as ReleaseBump;
  requireValue(bump === 'minor' || bump === 'patch', 'release bump must be minor or patch');
  requireValue(majorVersionPattern.test(majorVersion), 'major version must be a positive integer');
  parseUnitId('entry', deploymentId);
  const site = deployEnvironment();
  requireValue(environment === site.name, 'release environment differs from TARGET_ENVIRONMENT');
  const currentEntry = readCurrent(s3Store(bucket, environment), entryUnit, deploymentId);
  requireValue(currentEntry, `${deploymentId} has no composed entry`);
  const entry = currentEntry.record.entry;
  const prefix = publicReleasePrefix(majorVersion, environment, entry.deploymentType);
  const releasesKey = `${prefix}/releases.json`;
  const currentKey = `${prefix}/current.json`;
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-public-release-'));
  try {
    const releasesBefore = readPublic(bucket, releasesKey, site.region, path.join(temporary, 'releases-before'));
    const currentBefore = readPublic(bucket, currentKey, site.region, path.join(temporary, 'current-before'));
    const { releases, release } = upsertRelease(releasesBefore?.value ?? [], entry, majorVersion, bump);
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
