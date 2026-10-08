import { address, record, stringField } from '../lib/commands.js';
import type { CatalogRef } from '../lib/s3_catalog_store.js';
import { type Store, readCurrent } from '../lib/unit_record.js';
import { relayerUnit } from '../relayer/relayer_record.js';
import { addressList, pinnedRelease, readReleases, selectReleases } from '../relayer/selection.js';

export type ServingEntry = {
  deploymentId: string;
  portal: string;
  rollupVersion: string;
  token: string;
};

export type ServingRelayer = { ref: CatalogRef; inSnapshot: boolean };

// Only a catalog list failure stops composition. One stale or unreadable relayer is isolated so another may serve.
export async function servingRelayer(store: Store, entry: ServingEntry): Promise<ServingRelayer | null> {
  const prefix = 'deployments/relayer/';
  const ids = [...new Set(store.list(prefix)
    .map(key => /^deployments\/relayer\/([^/]+)\/current\.json$/.exec(key)?.[1])
    .filter((id): id is string => id !== undefined))].sort();
  const manifests = new Map<string, ReturnType<typeof readReleases>>();
  for (const id of ids) {
    try {
      const current = readCurrent(store, relayerUnit, id);
      if (!current || current.record.stage !== 'verified') continue;
      const receipt = current.record;
      if (receipt.rollupVersion !== entry.rollupVersion) continue;
      const url = stringField(receipt.manifestUrl, 'relayer manifest URL');
      let releases = manifests.get(url);
      if (!releases) {
        releases = readReleases(url);
        manifests.set(url, releases);
      }
      const entries = await releases;
      const pinned = pinnedRelease(entries, stringField(receipt.portal, 'pinned Portal', address));
      if (pinned.rollupVersion !== receipt.rollupVersion) continue;
      const advertised = entries.find(item => item.portal === entry.portal.toLowerCase());
      if (!advertised || advertised.label !== entry.deploymentId ||
          advertised.rollupVersion !== entry.rollupVersion || advertised.token !== entry.token.toLowerCase()) continue;
      const policy = record(receipt.policy, 'relayer policy');
      const selected = selectReleases(entries, pinned, {
        payoutTokens: addressList(policy.payoutTokens, 'payout tokens'),
        excludePortals: addressList(policy.excludePortals, 'exclude Portals'),
      }).selected;
      if (!selected.some(item => item.portal === advertised.portal)) continue;
      const snapshot = receipt.servedPortals as string[];
      return { ref: current.ref, inSnapshot: snapshot.some(portal => portal.toLowerCase() === advertised.portal) };
    } catch (error) {
      console.warn(`Skipping relayer ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return null;
}
