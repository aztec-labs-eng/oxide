import { address, record, requireValue, stringField } from '../lib/commands.js';
import { rollupVersionPattern } from '../lib/environment.js';

const field = stringField;

export type Release = Record<string, unknown> & {
  label: string;
  portal: string;
  rollupVersion: string;
  token: string;
};
export type Policy = { payoutTokens?: string[]; excludePortals?: string[] };
export type Selection = { selected: Release[]; skipped: { entry: Release; reason: 'excluded' | 'payout-token' }[] };

export function addressList(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const items = Array.isArray(value) ? value : field(value, name).split(',');
  requireValue(items.length > 0, `${name} must contain addresses`);
  const result = items.map(item => field(item, name, address).toLowerCase());
  requireValue(new Set(result).size === result.length, `${name} contains duplicate addresses`);
  return result;
}

export function parseReleases(value: unknown): Release[] {
  const doc = record(value, 'deployment manifest');
  requireValue(doc.schemaVersion === '4' && Array.isArray(doc.deployments), 'deployment manifest must use schema version 4');
  const portals = new Set<string>();
  const labels = new Set<string>();
  return doc.deployments.map((raw: unknown) => {
    const entry = record(raw, 'deployment');
    const label = field(entry.label, 'deployment label');
    const portal = field(entry.portal, 'deployment portal', address).toLowerCase();
    const rollupVersion = field(entry.rollupVersion, 'rollup version', rollupVersionPattern);
    const token = field(entry.token, 'deployment payout token', address).toLowerCase();
    requireValue(!portals.has(portal), `duplicate Portal ${portal} in deployment manifest`);
    requireValue(!labels.has(label), `duplicate label ${label} in deployment manifest`);
    portals.add(portal);
    labels.add(label);
    return { ...entry, label, portal, rollupVersion, token };
  });
}

export async function readReleases(url: string): Promise<Release[]> {
  const parsed = new URL(url);
  requireValue(parsed.protocol === 'https:' && !parsed.username && !parsed.password && !url.includes('@'),
    'manifest URL must be credential-free HTTPS');
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  requireValue(response.ok, `manifest fetch failed: HTTP ${response.status}`);
  return parseReleases(await response.json());
}

export function pinnedRelease(entries: Release[], portal: string): Release {
  const pinned = entries.find(entry => entry.portal === portal.toLowerCase());
  requireValue(pinned, `deployment manifest has no deployment with portal ${portal} (available: ${entries.map(e => `${e.label}:${e.portal}`).join(', ') || '(none)'})`);
  return pinned;
}

export function selectReleases(entries: Release[], pinned: Release, policy: Policy): Selection {
  const excluded = new Set(policy.excludePortals ?? []);
  const accepted = policy.payoutTokens && new Set(policy.payoutTokens);
  const selected: Release[] = [];
  const skipped: Selection['skipped'] = [];
  for (const entry of entries) {
    if (entry.withdrawalProtocol !== 'l1-operation' || entry.rollupVersion !== pinned.rollupVersion) continue;
    if (excluded.has(entry.portal)) skipped.push({ entry, reason: 'excluded' });
    else if (accepted && !accepted.has(entry.token)) skipped.push({ entry, reason: 'payout-token' });
    else selected.push(entry);
  }
  return { selected, skipped };
}
