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

// One release for each bridge of each deployment, with the fields its deployment shares. A bridge that stays in a
// later deployment is listed under both, so one Portal can have several releases; they must agree on the fields a
// relayer serves the Portal with.
export function parseReleases(value: unknown): Release[] {
  const doc = record(value, 'deployment manifest');
  requireValue(doc.schemaVersion === '5' && Array.isArray(doc.deployments), 'deployment manifest must use schema version 5');
  const byPortal = new Map<string, Release>();
  const labels = new Set<string>();
  return doc.deployments.flatMap((raw: unknown) => {
    const { bridges, ...shared } = record(raw, 'deployment');
    const label = field(shared.label, 'deployment label');
    requireValue(!labels.has(label), `duplicate label ${label} in deployment manifest`);
    labels.add(label);
    requireValue(Array.isArray(bridges) && bridges.length > 0, `deployment ${label} lists no bridges`);
    const rollupVersion = field(shared.rollupVersion, 'rollup version', rollupVersionPattern);
    return bridges.map((item: unknown) => {
      const bridge = record(item, `deployment ${label} bridge`);
      const portal = field(bridge.portal, 'deployment portal', address).toLowerCase();
      const token = field(bridge.token, 'deployment payout token', address).toLowerCase();
      const release: Release = { ...shared, ...bridge, label, portal, rollupVersion, token };
      const earlier = byPortal.get(portal);
      requireValue(earlier?.label !== label, `deployment ${label} lists Portal ${portal} twice`);
      const differs = earlier && servedFields.find(key => !sameValue(earlier[key], release[key]));
      requireValue(!differs, `Portal ${portal} has another ${differs} in ${label} than in ${earlier?.label}`);
      byPortal.set(portal, release);
      return release;
    });
  });
}

const servedFields = [
  'chainId', 'rollupVersion', 'withdrawalProtocol', 'token', 'underlying', 'l2Token', 'enclaveUrl', 'l2Broadcaster',
  'operationExecutor', 'plainWithdrawalExecutor', 'fpcFunder', 'proverSubsidy',
] as const;

function sameValue(a: unknown, b: unknown): boolean {
  return typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;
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
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.withdrawalProtocol !== 'l1-operation' || entry.rollupVersion !== pinned.rollupVersion) continue;
    // A Portal listed under several deployments gets one worker.
    if (seen.has(entry.portal)) continue;
    seen.add(entry.portal);
    if (excluded.has(entry.portal)) skipped.push({ entry, reason: 'excluded' });
    else if (accepted && !accepted.has(entry.token)) skipped.push({ entry, reason: 'payout-token' });
    else selected.push(entry);
  }
  return { selected, skipped };
}
