import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';
import { parseUnitId } from '../lib/unit_id.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import { type DeploymentType, type Entry, entryUnit, hasChannel, isApp, upgradeEntry } from './compose_deployment.js';
import { deletedEntryValues } from './entry_diff.js';

// Every public file is written here, and nothing else writes one. Category files label new deployments by version
// and backfilled history by deployment ID. The bridges files mirror the app files: they list the bridge view of each
// app deployment under its ID and label. The environment file lists every deployment that has a channel by its
// deployment ID, for relayers. Nothing writes the environment's `current.json`. Schema 5 lists each deployment's
// bridges; a schema 4 file is rewritten in the schema 5 shape, one bridge for each deployment. A republished
// deployment keeps, in `revisions`, the values that each republication overwrote or removed.
export type PublicRelease = Omit<Entry, 'warnings'> & {
  label: string;
  legacySource?: { url: string; sha256: string };
  revisions?: PublicRevision[];
};
// The values that one republication overwrote or removed, in the shape of the entry, with the `updatedAt` and
// `gitSha` of the replaced release. Each changed bridge keeps its `bridgeId`. Added values are not listed.
export type PublicRevision = { updatedAt: string; gitSha: string } & Record<string, unknown>;
export type PublicReleases = { schemaVersion: '5'; deployments: PublicRelease[] };
export type ReleaseBump = 'minor' | 'patch';
type PublicObject = { value: unknown; etag: string };

const majorVersionPattern = /^[1-9][0-9]*$/;
const releaseLabelPattern = /^v([1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const categoryByType: Record<DeploymentType, string> = {
  'oxide-bridge': 'bridges',
  'oxide-app': 'apps',
};

// The environment's public path for a major version; the category files live one level below it.
export function publicEnvironmentPrefix(majorVersion: string, environment: string): string {
  requireValue(majorVersionPattern.test(majorVersion), 'major version must be a positive integer');
  return `manifest/v${majorVersion}/${environment}`;
}

export function publicReleasePrefix(majorVersion: string, environment: string, type: DeploymentType): string {
  const category = categoryByType[type];
  requireValue(category !== undefined, 'unknown deployment type');
  return `${publicEnvironmentPrefix(majorVersion, environment)}/${category}`;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function byDeploymentId(a: PublicRelease, b: PublicRelease): number {
  return a.deploymentId.localeCompare(b.deploymentId, undefined, { numeric: true });
}

// Warnings describe the catalog entry's checks, not the public deployment configuration. Also remove them from
// stored releases written by older publishers when a release list is updated.
function withoutWarnings<T extends object>(value: T): Omit<T, 'warnings'> {
  const { warnings: _warnings, ...publicValue } = value as T & { warnings?: unknown };
  return publicValue;
}

// The release that replaces `stored`: it keeps the stored revisions, and adds one when the entry overwrites or
// removes a value of the stored release.
function nextRelease(stored: PublicRelease | undefined, entry: Entry, label: string): PublicRelease {
  const release = { ...withoutWarnings(entry), label };
  const revisions = [...(stored?.revisions ?? [])];
  if (stored) {
    const deleted = deletedEntryValues(stored, release);
    if (Object.keys(deleted).length) revisions.push({ updatedAt: stored.updatedAt, gitSha: stored.gitSha, ...deleted });
  }
  return { ...release, revisions };
}

function portalsOf(release: { bridges: { portal: string }[] }): string[] {
  return release.bridges.map(bridge => bridge.portal.toLowerCase());
}

function storedSchema(document: Record<string, unknown>, what: string): void {
  requireValue(
    document.schemaVersion === undefined || document.schemaVersion === '4' || document.schemaVersion === '5',
    `${what} has unsupported schemaVersion`,
  );
}

// The environment file lists each deployment with its Portals, labelled by deployment ID. A bridge that stays in a
// later deployment is listed under both. A deployment that drops a Portal it listed has moved, and is rejected.
// Republishing a deployment replaces its entry and keeps its revisions.
export function upsertEnvironmentRelease(
  value: unknown,
  entry: Entry,
): { releases: PublicReleases; release: PublicRelease } {
  requireValue(
    hasChannel(entry),
    `${entry.deploymentId} has no channel; only deployments with one are listed for relayers`,
  );
  const document = record(value, 'environment releases');
  storedSchema(document, 'environment releases');
  const deployments = document.deployments;
  requireValue(Array.isArray(deployments), 'environment releases.deployments must be an array');
  const releases = deployments.map((item, index) => {
    const stored = upgradeEntry(record(item, `environment releases.deployments[${index}]`)) as unknown as PublicRelease;
    const id = parseUnitId('entry', stored.deploymentId);
    requireValue(
      stored.label === id,
      `environment releases.deployments[${index}] is not labelled by its deployment ID`,
    );
    for (const portal of portalsOf(stored)) stringField(portal, `environment releases.deployments[${index}] Portal`);
    return withoutWarnings(stored);
  });
  const sameLabel = releases.find(stored => stored.deploymentId === entry.deploymentId);
  const dropped = sameLabel ? portalsOf(sameLabel).filter(portal => !portalsOf(entry).includes(portal)) : [];
  requireValue(dropped.length === 0, `${entry.deploymentId} is already listed for Portals ${dropped.join(', ')}`);
  const release = nextRelease(sameLabel, entry, entry.deploymentId);
  const index = releases.findIndex(stored => stored.deploymentId === entry.deploymentId);
  if (index === -1) releases.push(release);
  else releases[index] = release;
  return { releases: { schemaVersion: '5', deployments: releases.sort(byDeploymentId) }, release };
}

// The fields of a channel or an app that are not about its bridges. A bridge view leaves them out.
const appOnlyFields = new Set([
  'features',
  'operationExecutor',
  'l2Broadcaster',
  'withdrawalProtocol',
  'nameRegistry',
  'accountMetadataRegistry',
  'registrationController',
  'namePortal',
  'sipaFactory',
  'sipaRecoveryProtocol',
  'depositSIPAImplementation',
  'registrationSIPAImplementation',
  'addPasskeySIPAImplementation',
  'userOpSIPAImplementation',
  'forwardingTable',
  'feeToken',
  'sipaResolver',
  'resolverProofVerifier',
  'zkTranscriptLib',
  'accountFactory',
  'entryPoint',
  'paymaster',
  'resolverGatewayUrl',
  'resolverOperator',
  'ensDomain',
  'ensNode',
  'accountServiceUrl',
  'swapEscrowFactory',
  'swapEscrowFactoryV2',
  'skyEscrowFactory',
]);

// The fields that backfill_bridges_file reads from L1 when a release lacks them, each placed after the field it
// describes.
export const backfilledFields: Record<string, string> = {
  portalOwner: 'portalFactory',
  underlyingCodeHash: 'underlying',
  portalCodeHash: 'portal',
};

// Puts `name` after `anchor`, or at the end when `anchor` is absent.
export function insertAfter(
  value: Record<string, unknown>,
  anchor: string,
  name: string,
  field: unknown,
): Record<string, unknown> {
  if (!(anchor in value)) return { ...value, [name]: field };
  return Object.fromEntries(
    Object.entries(value).flatMap(entry => (entry[0] === anchor ? [entry, [name, field]] : [entry])),
  );
}

// The view to store when a deployment's view is republished. The publisher publishes a stored catalog entry without
// composing it again, so an entry composed before the backfilled fields existed lacks them. The view keeps each
// backfilled value that the stored view has and the new view lacks, in its place.
function withBackfilledFields(view: PublicRelease, stored: PublicRelease): PublicRelease {
  type Json = Record<string, unknown>;
  const keep = (next: Json, before: Json | undefined) =>
    Object.entries(backfilledFields).reduce(
      (value, [name, anchor]) =>
        before && name in before && !(name in value) ? insertAfter(value, anchor, name, before[name]) : value,
      next,
    );
  const storedBridges = stored.bridges as unknown as Json[];
  const bridges = (view.bridges as unknown as Json[]).map((bridge, index) =>
    keep(
      bridge,
      bridge.bridgeId === undefined
        ? storedBridges[index]
        : storedBridges.find(item => item.bridgeId === bridge.bridgeId),
    ),
  );
  return { ...keep(view as unknown as Json, stored as unknown as Json), bridges } as unknown as PublicRelease;
}

// The bridge view of a published app deployment: its ID, label and bridges, and the fields its bridges share, without
// the channel, the accounts, the names and the features. Each bridge keeps its forwarding-table row `key`. A reader of
// the bridges alone, such as a root in another repository that reuses the Portals, finds each deployment under the
// same ID and label as in apps/. Its revisions are those of the app release without those fields; a revision that
// changed only them is left out.
export function bridgeView(release: PublicRelease): PublicRelease {
  type Json = Record<string, unknown>;
  const keep = (value: Json) => Object.fromEntries(Object.entries(value).filter(([name]) => !appOnlyFields.has(name)));
  const changes = (value: Json, labels: string[]) => Object.keys(value).some(name => !labels.includes(name));
  const { revisions = [], ...current } = withoutWarnings(release) as unknown as Json & { revisions?: Json[] };
  const view = keep(current);
  view.bridges = (view.bridges as Json[]).map(keep);
  view.revisions = revisions.flatMap(revision => {
    const { bridges = [], ...fields } = keep(revision) as Json & { bridges?: Json[] };
    const changed = bridges.map(keep).filter(bridge => changes(bridge, ['bridgeId', 'key']));
    const kept = changed.length ? { ...fields, bridges: changed } : fields;
    return changes(kept, ['updatedAt', 'gitSha']) ? [kept] : [];
  });
  return view as unknown as PublicRelease;
}

// Adds or replaces the bridge view of one app deployment in the bridges file, and returns the view it stored. The view
// keeps the label of its app release. A bridges file that lists bridge deployments cannot also mirror the app list,
// because the two number their labels apart.
export function upsertBridgeView(
  value: unknown,
  view: PublicRelease,
): { releases: PublicReleases; view: PublicRelease } {
  const document = record(value, 'bridge releases');
  storedSchema(document, 'bridge releases');
  const deployments = document.deployments;
  requireValue(Array.isArray(deployments), 'bridge releases.deployments must be an array');
  const views = deployments.map(
    (item, index) => upgradeEntry(record(item, `bridge releases.deployments[${index}]`)) as unknown as PublicRelease,
  );
  requireValue(
    views.every(stored => stored.deploymentType === 'oxide-app'),
    'the bridges file lists bridge deployments, so it cannot mirror the app list',
  );
  requireValue(
    !views.some(stored => stored.deploymentId !== view.deploymentId && stored.label === view.label),
    `the bridges file already lists label ${view.label} for another deployment`,
  );
  const index = views.findIndex(stored => stored.deploymentId === view.deploymentId);
  const next = index === -1 ? view : withBackfilledFields(view, views[index]!);
  if (index === -1) views.push(next);
  else views[index] = next;
  return { releases: { schemaVersion: '5', deployments: views.sort(byDeploymentId) }, view: next };
}

export function upsertRelease(
  value: unknown,
  entry: Entry,
  majorVersion: string,
  bump: ReleaseBump = 'patch',
): { releases: PublicReleases; release: PublicRelease } {
  requireValue(majorVersionPattern.test(majorVersion), 'major version must be a positive integer');
  requireValue(bump === 'minor' || bump === 'patch', 'release bump must be minor or patch');
  // Accept older arrays, unversioned objects and schema 4, then write the schema 5 envelope.
  const document: Record<string, unknown> = Array.isArray(value)
    ? { deployments: value }
    : record(value, 'public releases');
  storedSchema(document, 'public releases');
  const deployments = document.deployments;
  requireValue(Array.isArray(deployments), 'public releases.deployments must be an array');
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  let latest: { minor: bigint; patch: bigint } | undefined;
  const releases = deployments.map((item, index) => {
    const stored = upgradeEntry(record(item, `public releases.deployments[${index}]`)) as unknown as PublicRelease;
    const id = parseUnitId('entry', stored.deploymentId);
    requireValue(!seenIds.has(id), `public releases has duplicate deployment ${id}`);
    seenIds.add(id);
    // Historical entries use their ID and do not advance the release version. This also upgrades older backfills.
    if (stored.legacySource !== undefined) return { ...withoutWarnings(stored), label: id };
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
    return { ...withoutWarnings(stored), label };
  });
  const index = releases.findIndex(release => release.deploymentId === entry.deploymentId);
  // A backfilled release lists an earlier pipeline's Portals; a deployment with its ID would replace them.
  requireValue(
    index === -1 || releases[index]!.legacySource === undefined,
    `${entry.deploymentId} is a backfilled earlier release; give the deployment another ID`,
  );
  let label: string;
  if (index !== -1) label = releases[index]!.label;
  else if (!latest) label = `v${majorVersion}.0.0`;
  else if (bump === 'minor') label = `v${majorVersion}.${latest.minor + 1n}.0`;
  else label = `v${majorVersion}.${latest.minor}.${latest.patch + 1n}`;
  const release = nextRelease(index === -1 ? undefined : releases[index], entry, label);
  if (index === -1) releases.push(release);
  else releases[index] = release;
  return { releases: { schemaVersion: '5', deployments: releases.sort(byDeploymentId) }, release };
}

export function readPublic(bucket: string, key: string, region: string, file: string): PublicObject | undefined {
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

export function writePublic(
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
    deploymentId &&
      majorVersion &&
      bucket &&
      environment &&
      extra.length <= 2 &&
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
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-public-release-'));
  try {
    // Every file is read and its next value computed before anything is written, so a rejected entry changes no
    // file. Each write then succeeds only if nobody changed that file since (ETag) and is read back. S3 replaces
    // each object atomically, but the files are not one transaction.
    const files: { key: string; name: string; before: PublicObject | undefined; value: unknown }[] = [];
    const plan = (key: string, name: string, next: (before: unknown) => unknown) => {
      const before = readPublic(bucket, key, site.region, path.join(temporary, `${name}-before`));
      files.push({ key, name, before, value: next(before?.value) });
    };
    // The category files: the release list its clients choose from, and the current selection marker.
    let release: PublicRelease | undefined;
    plan(`${prefix}/releases.json`, 'releases', before => {
      const result = upsertRelease(before ?? [], entry, majorVersion, bump);
      release = result.release;
      return result.releases;
    });
    plan(`${prefix}/current.json`, 'current', () => release);
    // The bridges files mirror the app files: the bridge view of each app deployment, under the same ID and label.
    const bridgesPrefix = publicReleasePrefix(majorVersion, environment, 'oxide-bridge');
    if (isApp(entry)) {
      let view: PublicRelease | undefined;
      plan(`${bridgesPrefix}/releases.json`, 'bridge releases', before => {
        const result = upsertBridgeView(before ?? { schemaVersion: '5', deployments: [] }, bridgeView(release!));
        view = result.view;
        return result.releases;
      });
      plan(`${bridgesPrefix}/current.json`, 'bridge current', () => view);
    } else {
      const stored = files[0]!.before?.value as { deployments?: unknown } | unknown[] | undefined;
      const listed = Array.isArray(stored) ? stored : Array.isArray(stored?.deployments) ? stored.deployments : [];
      requireValue(
        !listed.some(item => (item as { deploymentType?: unknown }).deploymentType === 'oxide-app'),
        'the bridges file mirrors the app list, so it cannot list bridge deployments',
      );
    }
    // The environment file: every deployment with a channel, for relayers. It has no current marker.
    if (hasChannel(entry)) {
      plan(
        `${publicEnvironmentPrefix(majorVersion, environment)}/releases.json`,
        'environment releases',
        before => upsertEnvironmentRelease(before ?? { schemaVersion: '5', deployments: [] }, entry).releases,
      );
    }
    for (const { key, name, before, value } of files) {
      const url = `https://${site.domain}/${key.slice('manifest/'.length)}`;
      if (same(before?.value, value)) {
        console.log(`Unchanged: ${url}`);
        continue;
      }
      writePublic(bucket, key, site.region, value, before, path.join(temporary, `${name}-next`));
      requireValue(
        same(readPublic(bucket, key, site.region, path.join(temporary, `${name}-check`))?.value, value),
        `public ${name} readback differs`,
      );
      console.log(`Published: ${url}`);
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
