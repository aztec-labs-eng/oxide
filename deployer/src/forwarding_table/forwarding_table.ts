import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { address, cleanCommit, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { environmentName, rollupVersionPattern } from '../lib/environment.js';
import { type CatalogRef, fetchCatalogBytes, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { seedName } from '../lib/seed_name.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireAnchor,
  requireDependency,
  s3Store,
  sameIdentity,
  sameRef,
  unitDirectory,
} from '../lib/unit_record.js';
import {
  contractAddress,
  ethpvars,
  liveCall,
  liveCodeHash,
  nameOwner,
  readJson,
  releaseAddresses,
  writeJson,
  zeroAddress,
} from '../names/common.js';
import { bridgeRefsFile, bridgeRole, resolveRowBridges, rowKeyPattern } from '../names/row_bridges.js';

export { bridgeRole, rowKeyPattern };

type Json = Record<string, unknown>;

// `beneficiaryRow` names the row whose bridge's FPC funder is the table beneficiary. The FPC funder converts only its
// bridge's token, so only that row can charge a beneficiary fee. Name-core writes the rows and their fees.
export type ForwardingTableSeed = { beneficiaryRow: string };

export function parseForwardingTableSeedDocument(value: unknown): ForwardingTableSeed {
  const document = record(value, 'forwarding-table seed');
  requireValue(
    Object.keys(document).length === 1 && 'beneficiaryRow' in document,
    'forwarding-table seed must contain only beneficiaryRow; name-core holds the rows and their fees',
  );
  return { beneficiaryRow: stringField(document.beneficiaryRow, 'forwarding-table beneficiaryRow', rowKeyPattern) };
}

// The table beneficiary: the FPC funder of the beneficiary row's bridge. A bridge revision can deploy a new funder, so
// the beneficiary follows it.
export function forwardingTableBeneficiary(bridge: BridgeReceipt): string {
  return bridge.fpcFunder.toLowerCase();
}

export function forwardingTableSeedFile(environment: string, id: string): string {
  stringField(environment, 'environment', environmentName);
  parseUnitId('forwardingTable', id);
  return path.join(root, 'environments/deployments/seeds', environment, 'forwarding-tables', `${seedName(environment, id)}.json`);
}

export function readForwardingTableSeed(environment: string, id: string): { seed: ForwardingTableSeed; sha256: string } {
  const file = forwardingTableSeedFile(environment, id);
  requireValue(existsSync(file), `missing checked-in forwarding-table seed: ${file}`);
  const bytes = readFileSync(file);
  return { seed: parseForwardingTableSeedDocument(parseJson(bytes, 'forwarding-table seed')), sha256: sha256(bytes) };
}

export type ForwardingTableBody = Json & {
  owner: string;
  rollupVersion: string;
  // The table address. Each SIPA factory pins it, so it is fixed for the ID.
  table: string;
  // The constructor's beneficiary, so it is fixed for the ID; `beneficiary` is the current one.
  initialBeneficiary: string;
  beneficiary: string;
  // The only row that can charge a beneficiary fee. Name-core writes the fees of the rows for life, so it is fixed
  // for the ID.
  beneficiaryRow: string;
  calls: Json;
};

export type ForwardingTableReceipt = UnitRecord<ForwardingTableBody>;

// The table that routes the sweeps of every SIPA of the factories that pin it, for one rollup version. The owner, the
// rollup version and the first beneficiary are constructor inputs, so they are fixed for the ID, and so is the table
// address. The table deploys before name-core, because each SIPA factory pins it. Name-core then writes a row for
// each token, with the fees of its own factories. A revision can change only the beneficiary, which follows the FPC
// funder of the beneficiary row's bridge. The table is append-only, so a new Portal for a listed token or a new fee
// for a listed factory needs a new table ID, and so new factories.
export const forwardingTableUnit: UnitSpec<ForwardingTableBody> = {
  kind: 'forwardingTable',
  stages: ['deployed'],
  anchoredBy: [],
  fixed: body => ({
    owner: body.owner,
    rollupVersion: body.rollupVersion,
    initialBeneficiary: body.initialBeneficiary,
    table: body.table,
    beneficiaryRow: body.beneficiaryRow,
  }),
  facts: ({ sourceCommit: _commit, plans: _plans, observed: _observed, ...facts }) => facts,
  parseBody: (r, { requires }) => {
    const beneficiaryRow = stringField(r.beneficiaryRow, 'forwarding-table beneficiary row', rowKeyPattern);
    requireDependency(requires, bridgeRole(beneficiaryRow), 'bridge', 'identity');
    requireValue(
      Object.keys(requires).every(role => role === bridgeRole(beneficiaryRow)),
      'a forwarding table requires only the bridge of its beneficiary row',
    );
    return {
      ...r,
      owner: stringField(r.owner, 'forwarding-table owner', address),
      rollupVersion: stringField(r.rollupVersion, 'forwarding-table rollup version', rollupVersionPattern),
      table: stringField(r.table, 'forwarding table', address).toLowerCase(),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address).toLowerCase(),
      beneficiary: stringField(r.beneficiary, 'forwarding-table beneficiary', address).toLowerCase(),
      beneficiaryRow,
      calls: record(r.calls, 'recorded calls'),
    };
  },
};

export function readForwardingTable(store: Store, ref: unknown): ForwardingTableReceipt {
  return readRecord(store, forwardingTableUnit, ref);
}

// The bridge of the table's beneficiary row, which must still have the identity the table recorded.
export function forwardingTableBridge(store: Store, table: ForwardingTableReceipt): BridgeReceipt {
  const upstream = table.requires[bridgeRole(table.beneficiaryRow)]!;
  const bridge = readBridge(store, upstream.ref);
  requireValue(
    sameIdentity(bridge, upstream),
    `requires.${bridgeRole(table.beneficiaryRow)} recorded another identity than ${bridge.id} has`,
  );
  return bridge;
}

type Resolved = {
  bridge: BridgeReceipt;
  token: string;
  rollupVersion: string;
  l1ChainId: number;
  requires: Requires;
};

// The bridge of the beneficiary row, from the bridges of a run. The table needs no other bridge: name-core binds the
// bridge of each row and writes the rows.
export function resolveForwardingTable(
  store: Store,
  seed: ForwardingTableSeed,
  bridgeRefs: Record<string, CatalogRef>,
): Resolved {
  const ref = bridgeRefs[seed.beneficiaryRow];
  requireValue(ref, `the bridges of the run have no beneficiary row ${seed.beneficiaryRow}`);
  const resolved = resolveRowBridges(store, { [seed.beneficiaryRow]: ref });
  const { bridge, token } = resolved.bridges[seed.beneficiaryRow]!;
  return {
    bridge,
    token,
    rollupVersion: resolved.rollupVersion,
    l1ChainId: resolved.l1ChainId,
    requires: resolved.requires,
  };
}

export function requireLive(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs: ${String(actual)}`);
}

// prepare_forwarding_table BRIDGE_REFS_JSON BUCKET ENVIRONMENT FORWARDING_TABLE_ID OUTPUT_DIR
// BRIDGE_REFS_JSON maps each row key to the bridge reference of that row; the table reads only its beneficiary row.
export function prepareForwardingTable(args: string[]): void {
  const [bridgesFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    bridgesFile && bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_forwarding_table BRIDGE_REFS_JSON BUCKET ENVIRONMENT FORWARDING_TABLE_ID OUTPUT_DIR',
  );
  parseUnitId('forwardingTable', id);
  const store = s3Store(bucket, environment);
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  const resolved = resolveForwardingTable(store, seed, bridgeRefsFile(bridgesFile, environment));
  const { bridge, token, rollupVersion } = resolved;
  // The name owner owns the table, as it owns the name contracts. Name-core writes the rows with the same key.
  const owner = nameOwner(environment);
  const current = readCurrent(store, forwardingTableUnit, id);
  const beneficiary = forwardingTableBeneficiary(bridge);
  const initialBeneficiary = current?.record.initialBeneficiary ?? beneficiary;
  requireAnchor(
    forwardingTableUnit,
    current,
    {
      owner,
      rollupVersion,
      initialBeneficiary,
      table: current?.record.table ?? zeroAddress,
      beneficiaryRow: seed.beneficiaryRow,
    } as ForwardingTableBody,
    resolved.requires,
  );
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  requireLive(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim(), resolved.l1ChainId, 'L1 chain ID');
  const key = seed.beneficiaryRow;
  requireLive(liveCodeHash(bridge.portal, rpc), bridge.portalDeployment.codeHash, `row ${key} Portal code hash`);
  requireLive(liveCall(rpc, bridge.portal, 'UNDERLYING()(address)'), token, `row ${key} Portal underlying`);
  requireLive(
    liveCall(rpc, bridge.portal, 'ROLLUP_VERSION()(uint256)').split(' ')[0],
    rollupVersion,
    `row ${key} Portal rollup version`,
  );
  writeFileSync(
    path.join(directory, 'forwarding-table.ethpvars'),
    ethpvars({ chainId: resolved.l1ChainId, owner, rollupVersion, initialBeneficiary, beneficiary }),
    { mode: 0o600 },
  );
  // The values the repoint calls left at the last publish; a repoint must start from them.
  writeJson(path.join(directory, 'forwarding-table-calls.json'), current?.record.calls ?? {});
  writeJson(path.join(directory, 'forwarding-table-selection.json'), {
    bridges: { [key]: resolved.requires[bridgeRole(key)]!.ref },
    requires: resolved.requires,
    owner,
    rollupVersion,
    initialBeneficiary,
    seed,
    seedSha256,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
  });
  console.log(JSON.stringify({ workspace: `${environment}__${id}`, beneficiaryRow: key, bridge: bridge.id }, null, 2));
}

// publish_forwarding_table OUTPUT_DIR BUCKET ENVIRONMENT FORWARDING_TABLE_ID
export async function publishForwardingTable(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: publish_forwarding_table OUTPUT_DIR BUCKET ENVIRONMENT FORWARDING_TABLE_ID',
  );
  const selection = readJson(path.join(directory, 'forwarding-table-selection.json'), 'forwarding-table selection');
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  requireValue(cleanCommit() === sourceCommit, 'published source revision differs from prepared checkout');
  const store = s3Store(bucket, environment);
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  requireValue(seedSha256 === selection.seedSha256, 'forwarding-table seed changed since preparation');
  const resolved = resolveForwardingTable(
    store,
    seed,
    Object.fromEntries(
      Object.entries(record(selection.bridges, 'selected bridges')).map(([key, ref]) => [
        key,
        parseRevisionRef(ref, environment, 'bridge').ref,
      ]),
    ),
  );
  const current = readCurrent(store, forwardingTableUnit, id);
  const expected =
    selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'forwardingTable').ref;
  requireValue(sameRef(current?.ref, expected), 'forwarding-table current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('forwarding-table', `${environment}__${id}`, rpc);
  const table = contractAddress(release, 'forwardingTable').toLowerCase();
  requireValue(
    !current || current.record.table === table,
    `the forwarding table moved from ${current?.record.table} to ${table}; it is fixed for ${id}`,
  );
  const owner = stringField(selection.owner, 'owner', address);
  const beneficiary = forwardingTableBeneficiary(resolved.bridge);
  requireLive(liveCall(rpc, table, 'owner()(address)'), owner, 'forwarding-table owner');
  requireLive(liveCall(rpc, table, 'ROLLUP_VERSION()(uint256)').split(' ')[0], resolved.rollupVersion, 'table rollup version');
  requireLive(liveCall(rpc, table, '$beneficiary()(address)'), beneficiary, 'table beneficiary');
  const plans = Object.fromEntries(
    ['forwarding-table'].map(stage => {
      const ref = parseCatalogRef(
        readJson(path.join(directory, 'plans', `${stage}-plan-ref.json`), `${stage} plan reference`),
        environment,
        `${unitDirectory('forwardingTable', id)}/plans/${stage}/`,
      );
      fetchCatalogBytes(bucket, ref);
      return [stage, ref];
    }),
  );
  const receipt = {
    stage: 'deployed',
    requires: resolved.requires,
    sourceCommit,
    owner,
    rollupVersion: resolved.rollupVersion,
    table,
    initialBeneficiary: stringField(selection.initialBeneficiary, 'initial beneficiary', address).toLowerCase(),
    beneficiary,
    beneficiaryRow: seed.beneficiaryRow,
    seed,
    seedSha256,
    calls: { setBeneficiary: beneficiary },
    plans,
    observed: { block: run('cast', ['block-number', '--rpc-url', rpc]).stdout.trim() },
  };
  const { ref, record: published } = publishRevision(store, forwardingTableUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'forwarding-table-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}
