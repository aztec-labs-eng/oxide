import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { parseJson, record, requireValue, stringField } from '../lib/commands.js';
import { deployEnvironment, environmentChain } from '../lib/environment.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import { readCurrent, s3Store } from '../lib/unit_record.js';
import { entryUnit } from './compose_deployment.js';
import {
  type PublicRelease,
  type PublicReleases,
  publicReleasePrefix,
  readPublic,
  writePublic,
} from './publish_deployment_manifest.js';

type Json = Record<string, unknown>;

// An earlier pipeline published schema 4 manifests, one entry for each Portal. Clients that move users from those
// Portals read them from the app release list of this pipeline. A backfill lists chosen entries there as one app
// deployment: the fields that every chosen entry shares go on the deployment, and the other fields of each entry
// go on its bridge. A client that reads each bridge as the deployment fields with the bridge fields over them
// gets each earlier entry back.

// Fields that each earlier entry must have, because clients read them for every Portal.
const requiredFields = [
  'label',
  'deployedAt',
  'updatedAt',
  'chainId',
  'rollupVersion',
  'portal',
  'token',
  'l2Token',
  'enclaveUrl',
  'plainWithdrawalExecutor',
];
// Fields of an earlier entry that describe how the earlier pipeline listed it, not its contracts.
const listingFields = ['label', 'warnings', 'deploymentId', 'deploymentType'];

const address = /^0x[0-9a-fA-F]{40}$/;

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export type LegacySource = { url: string; sha256: string; document: unknown };

// The app deployment that lists the chosen entries of an earlier schema 4 manifest, labelled by its deployment ID.
export function legacyRelease(
  source: LegacySource,
  labels: string[],
  deploymentId: string,
  chainId: number,
): PublicRelease {
  parseUnitId('entry', deploymentId);
  requireValue(labels.length > 0 && new Set(labels).size === labels.length, 'give each earlier label once');
  const document = record(source.document, 'earlier manifest');
  requireValue(document.schemaVersion === '4', 'the earlier manifest must use schema version 4');
  requireValue(Array.isArray(document.deployments), 'the earlier manifest has no deployments');
  const all = document.deployments.map((item, index) => record(item, `earlier deployments[${index}]`));
  const entries = labels.map(label => {
    const matches = all.filter(item => item.label === label);
    requireValue(matches.length === 1, `the earlier manifest lists ${matches.length} entries with label ${label}`);
    const entry = matches[0]!;
    for (const field of requiredFields) {
      requireValue(typeof entry[field] === 'string' && entry[field] !== '', `${label} has no ${field}`);
    }
    for (const field of ['portal', 'token', 'plainWithdrawalExecutor'])
      stringField(entry[field], `${label} ${field}`, address);
    requireValue(entry.chainId === String(chainId), `${label} is on chain ${String(entry.chainId)}, not ${chainId}`);
    return entry;
  });
  const portals = entries.map(entry => String(entry.portal).toLowerCase());
  requireValue(new Set(portals).size === portals.length, 'two earlier entries name the same Portal');

  const kept = entries.map(entry =>
    Object.fromEntries(Object.entries(entry).filter(([name]) => !listingFields.includes(name))),
  );
  const shared: Json = Object.fromEntries(
    Object.entries(kept[0]!).filter(([name, value]) => kept.every(entry => name in entry && same(entry[name], value))),
  );
  const bridges = kept.map((entry, index) => ({
    ...Object.fromEntries(Object.entries(entry).filter(([name]) => !(name in shared))),
    legacyLabel: labels[index],
  }));
  return {
    ...shared,
    deploymentId,
    deploymentType: 'oxide-app',
    label: deploymentId,
    legacySource: { url: source.url, sha256: source.sha256 },
    bridges,
  } as unknown as PublicRelease;
}

// Compare the selected entries as clients read them. The source file can change when other entries change, and
// callers can give the labels in another order. Keep the original source URL and hash when these entries match.
function importedEntries(release: PublicRelease): Json[] {
  const { bridges, legacySource: _source, label: _label, ...shared } = release;
  return bridges
    .map(bridge => ({ ...shared, ...bridge }))
    .sort((a, b) => String(a.portal).toLowerCase().localeCompare(String(b.portal).toLowerCase()));
}

// Add history without replacing any release. A repeated import keeps the stored entry and its source provenance.
export function backfillReleases(existing: unknown, release: PublicRelease): PublicReleases {
  const document = Array.isArray(existing)
    ? { deployments: existing }
    : record(existing === undefined ? { deployments: [] } : existing, 'public releases');
  requireValue(Array.isArray(document.deployments), 'public releases.deployments must be an array');
  requireValue(
    document.deployments.length === 0 || document.schemaVersion === '5',
    'existing app history must use schema version 5',
  );
  const deployments = document.deployments as PublicRelease[];
  const stored = deployments.find(item => item.deploymentId === release.deploymentId);
  if (stored) {
    requireValue(
      stored.legacySource !== undefined,
      `${release.deploymentId} is a published deployment; give the backfill another --deployment-id`,
    );
    requireValue(
      isDeepStrictEqual(importedEntries(stored), importedEntries(release)),
      `${release.deploymentId} already has another historical configuration; existing imports cannot be replaced`,
    );
    return { ...document, schemaVersion: '5', deployments };
  }
  const portals = new Set(importedEntries(release).map(entry => String(entry.portal).toLowerCase()));
  const duplicate = deployments.find(
    item =>
      item.legacySource !== undefined &&
      importedEntries(item).some(entry => portals.has(String(entry.portal).toLowerCase())),
  );
  requireValue(!duplicate, `selected Portals are already imported under ${duplicate?.deploymentId}`);
  return { ...document, schemaVersion: '5', deployments: [...deployments, release] };
}

async function readSource(source: string): Promise<LegacySource> {
  let bytes: Buffer;
  if (/^https:\/\//.test(source)) {
    const response = await fetch(source);
    requireValue(response.ok, `cannot read ${source}: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    bytes = readFileSync(source);
  }
  return { url: source, sha256: sha256(bytes), document: parseJson(bytes, source) };
}

// backfill_legacy_release MAJOR_VERSION BUCKET ENVIRONMENT SOURCE LABEL... [--deployment-id ID] [--write]
export async function backfillLegacyRelease(args: string[]): Promise<void> {
  const usage =
    'usage: backfill_legacy_release MAJOR_VERSION BUCKET ENVIRONMENT SOURCE_MANIFEST LABEL... ' +
    '[--deployment-id DEPLOYMENT_ID] [--write]';
  const positional: string[] = [];
  let deploymentId = 'dep-legacy';
  let write = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--write') write = true;
    else if (args[index] === '--deployment-id') deploymentId = String(args[++index] ?? '');
    else positional.push(args[index]!);
  }
  const [majorVersion, bucket, environment, source, ...labels] = positional;
  requireValue(majorVersion && bucket && environment && source && labels.length > 0, usage);
  const site = deployEnvironment();
  requireValue(environment === site.name, 'release environment differs from TARGET_ENVIRONMENT');
  const key = `${publicReleasePrefix(majorVersion, environment, 'oxide-app')}/releases.json`;
  // A deployment of this pipeline with the same ID would replace the backfill when it is published.
  requireValue(
    readCurrent(s3Store(bucket, environment), entryUnit, deploymentId) === undefined,
    `${deploymentId} is a deployment of this pipeline; give the backfill another --deployment-id`,
  );
  const release = legacyRelease(await readSource(source), labels, deploymentId, environmentChain(environment).chainId);
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'oxide-legacy-release-'));
  try {
    const before = readPublic(bucket, key, site.region, path.join(temporary, 'before'));
    const releases = backfillReleases(before?.value, release);
    const url = `https://${site.domain}/${key.slice('manifest/'.length)}`;
    console.log(JSON.stringify(releases, null, 2));
    if (same(before?.value, releases)) {
      console.log(`Unchanged: ${url}`);
      return;
    }
    if (!write) {
      console.log(`Would publish ${url}; run again with --write to publish it.`);
      return;
    }
    writePublic(bucket, key, site.region, releases, before, path.join(temporary, 'next'));
    requireValue(
      same(readPublic(bucket, key, site.region, path.join(temporary, 'check'))?.value, releases),
      'public releases readback differs',
    );
    console.log(`Published: ${url}`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
