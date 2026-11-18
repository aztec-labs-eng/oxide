import { readFileSync } from 'node:fs';

import { type BridgeReceipt, bridgeUnit, readBridge } from '../bridge/bridge_receipt.js';
import { parseSeed } from '../bridge/parse_bridge_seed.js';
import { parseJson, record, requireValue } from '../lib/commands.js';
import { type CatalogRef } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Requires,
  type Store,
  dependency,
  parseRevisionRef,
  readCurrent,
  requireCurrentRevision,
  s3Store,
} from '../lib/unit_record.js';
import { writeJson } from './common.js';

// A row key names one token of an app, such as dai or susds. The default bridge ID brg-<key>-<tag> must stay a unit
// ID of at most 32 characters, so a key has at most 12 characters.
export const rowKeyPattern = /^[a-z][a-z0-9]{0,11}$/;

// The requires role of the bridge of a row.
export function bridgeRole(key: string): string {
  return `bridge:${key}`;
}

export type RowBridges = Record<string, { ref: CatalogRef; bridge: BridgeReceipt; token: string }>;

export type ResolvedRowBridges = {
  bridges: RowBridges;
  rollupVersion: string;
  l1ChainId: number;
  l1GenesisHash: string;
  requires: Requires;
};

// The current revision of the bridge of each row. Every bridge is on one L1 and one L2, and every row has its own
// token.
export function resolveRowBridges(store: Store, bridgeRefs: Record<string, CatalogRef>): ResolvedRowBridges {
  requireValue(Object.keys(bridgeRefs).length > 0, 'an app needs at least one bridge');
  const bridges: RowBridges = {};
  for (const [key, ref] of Object.entries(bridgeRefs)) {
    requireValue(rowKeyPattern.test(key), `invalid row key: ${key}`);
    const bridge = readBridge(store, ref);
    requireCurrentRevision(store, bridgeUnit, bridge.id, ref, `bridge ${bridge.id} reference is not its current revision`);
    const token = parseSeed(store.fetch(bridge.seed)).underlyingAddress.toLowerCase();
    bridges[key] = { ref, bridge, token };
  }
  const all = Object.values(bridges);
  const chains = new Set(all.map(item => `${item.bridge.l1ChainId}/${item.bridge.l1GenesisHash.toLowerCase()}`));
  requireValue(chains.size === 1, 'the bridges of the rows are on more than one L1 chain');
  const versions = new Set(all.map(item => item.bridge.rollupVersion));
  requireValue(versions.size === 1, 'the bridges of the rows are on more than one rollup version');
  const tokens = all.map(item => item.token);
  requireValue(new Set(tokens).size === tokens.length, 'two rows have the same token');
  const ids = all.map(item => item.bridge.id);
  requireValue(new Set(ids).size === ids.length, 'two rows name the same bridge');
  return {
    bridges,
    rollupVersion: [...versions][0]!,
    l1ChainId: all[0]!.bridge.l1ChainId,
    l1GenesisHash: all[0]!.bridge.l1GenesisHash.toLowerCase(),
    requires: Object.fromEntries(
      Object.entries(bridges).map(([key, item]) => [bridgeRole(key), dependency('identity', item.ref, item.bridge)]),
    ),
  };
}

// The bridge reference of each row, from a JSON file that maps row keys to references.
export function bridgeRefsFile(file: string, environment: string): Record<string, CatalogRef> {
  const value = record(parseJson(readFileSync(file), file), 'bridge references');
  return Object.fromEntries(
    Object.entries(value).map(([key, ref]) => [key, parseRevisionRef(ref, environment, 'bridge').ref]),
  );
}

// The row key of each bridge role in `requires`.
export function rowKeys(requires: Requires): string[] {
  return Object.keys(requires)
    .filter(role => role.startsWith('bridge:'))
    .map(role => role.slice('bridge:'.length))
    .sort();
}

// current_bridge_refs BUCKET ENVIRONMENT OUTPUT_JSON KEY=BRIDGE_ID...: writes the current revision of each row's
// bridge, keyed by row. A run deploys the bridges one at a time, so it reads the references back from the catalog.
export function currentBridgeRefs(args: string[]): void {
  const [bucket, environment, out, ...pairs] = args;
  requireValue(
    bucket && environment && out && pairs.length > 0,
    'usage: current_bridge_refs BUCKET ENVIRONMENT OUTPUT_JSON KEY=BRIDGE_ID...',
  );
  const store = s3Store(bucket, environment);
  const refs: Record<string, CatalogRef> = {};
  for (const pair of pairs) {
    const [key, id, ...rest] = pair.split('=');
    requireValue(key && id && rest.length === 0 && rowKeyPattern.test(key), `invalid row bridge: ${pair}`);
    requireValue(!(key in refs), `row ${key} is named twice`);
    const current = readCurrent(store, bridgeUnit, parseUnitId('bridge', id));
    requireValue(current, `bridge ${id} has no revision`);
    refs[key] = current.ref;
  }
  writeJson(out, refs);
  console.log(JSON.stringify(refs, null, 2));
}
