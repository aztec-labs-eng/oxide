import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type PublicClient,
  createPublicClient,
  http,
  parseAbi,
} from 'viem';

import { type BridgeReceipt, bridgeUnit, readBridge } from '../bridge/bridge_receipt.js';
import { parseSeed, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import type { bridgeInputs } from '../bridge/prepare_bridge_inputs.js';
import { address, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { environmentName, rollupVersionPattern } from '../lib/environment.js';
import { type CatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { seedName } from '../lib/seed_name.js';
import { etherplanMixer, parseUnitId } from '../lib/unit_id.js';
import {
  type Requires,
  type Store,
  type UnitRecord,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  publishRevision,
  readCurrent,
  readRecord,
  requireAnchor,
  requireCurrentRevision,
  requireDependency,
  s3Store,
  sameRef,
  unchangedRevision,
} from '../lib/unit_record.js';
import { type UnitResult, unitResource } from '../lib/unit_result.js';
import { liveCall, zeroAddress } from '../names/common.js';

type Json = Record<string, unknown>;
const decimal = /^(0|[1-9][0-9]*)$/;

// A row key names one token of a table, such as dai or susds. The default bridge ID brg-<key>-<tag> must stay a unit
// ID of at most 32 characters, so a key has at most 12 characters.
export const rowKeyPattern = /^[a-z][a-z0-9]{0,11}$/;

// The values of the Solidity `Intent` (`Intent.sol`) that a row can list, by their seed names.
export const intentNumbers = { deposit: 1, registration: 2, add_passkey: 4 } as const;
export type IntentName = keyof typeof intentNumbers;
const intentNames = Object.keys(intentNumbers) as IntentName[];

export type IntentFees = { sweepTip: string; beneficiaryFee: string };
export type RowIntents = Partial<Record<IntentName, IntentFees>>;
// `beneficiaryRow` names the row whose bridge's FPC funder is the table beneficiary. The FPC funder converts only its
// bridge's token, so only that row can charge a beneficiary fee.
export type ForwardingTableSeed = { beneficiaryRow: string; rows: Record<string, { intents: RowIntents }> };

function parseIntents(value: unknown, what: string): RowIntents {
  const raw = record(value, what);
  requireValue(Object.keys(raw).length > 0, `${what} must list at least one intent`);
  return Object.fromEntries(
    Object.entries(raw).map(([name, fees]) => {
      requireValue((intentNames as string[]).includes(name), `${what} has an unknown intent: ${name}`);
      const f = record(fees, `${what}.${name}`);
      requireValue(
        Object.keys(f).length === 2 && 'sweepTip' in f && 'beneficiaryFee' in f,
        `${what}.${name} must contain only sweepTip and beneficiaryFee`,
      );
      const sweepTip = stringField(f.sweepTip, `${what}.${name}.sweepTip`, decimal);
      const beneficiaryFee = stringField(f.beneficiaryFee, `${what}.${name}.beneficiaryFee`, decimal);
      requireValue(BigInt(sweepTip) > 0n, `${what}.${name}.sweepTip must be positive`);
      requireValue(
        BigInt(sweepTip) < 2n ** 128n && BigInt(beneficiaryFee) < 2n ** 128n,
        `${what}.${name} fees must fit in 128 bits`,
      );
      return [name, { sweepTip, beneficiaryFee }];
    }),
  ) as RowIntents;
}

export function parseForwardingTableSeedDocument(value: unknown): ForwardingTableSeed {
  const document = record(value, 'forwarding-table seed');
  requireValue(
    Object.keys(document).length === 2 && 'beneficiaryRow' in document && 'rows' in document,
    'forwarding-table seed must contain only beneficiaryRow and rows',
  );
  const beneficiaryRow = stringField(document.beneficiaryRow, 'forwarding-table beneficiaryRow', rowKeyPattern);
  const rows = record(document.rows, 'forwarding-table rows');
  requireValue(Object.keys(rows).length > 0, 'forwarding-table seed must list at least one row');
  requireValue(beneficiaryRow in rows, `forwarding-table beneficiaryRow ${beneficiaryRow} is not a row of the seed`);
  return {
    beneficiaryRow,
    rows: Object.fromEntries(
      Object.entries(rows).map(([key, row]) => {
        requireValue(rowKeyPattern.test(key), `forwarding-table row key must match ${rowKeyPattern}: ${key}`);
        const r = record(row, `row ${key}`);
        requireValue(Object.keys(r).length === 1 && 'intents' in r, `row ${key} must contain only intents`);
        const intents = parseIntents(r.intents, `row ${key} intents`);
        requireValue(
          key === beneficiaryRow || Object.values(intents).every(fees => BigInt(fees.beneficiaryFee) === 0n),
          `row ${key} charges a beneficiary fee, but only the beneficiary row ${beneficiaryRow} can`,
        );
        return [key, { intents }];
      }),
    ),
  };
}

// The table beneficiary: the FPC funder of the beneficiary row's bridge. A bridge revision can deploy a new funder, so
// the beneficiary follows it.
export function forwardingTableBeneficiary(
  seed: ForwardingTableSeed,
  bridges: Record<string, { bridge: BridgeReceipt }>,
): string {
  return bridges[seed.beneficiaryRow]!.bridge.fpcFunder.toLowerCase();
}

export function forwardingTableSeedFile(environment: string, id: string): string {
  stringField(environment, 'environment', environmentName);
  parseUnitId('forwardingTable', id);
  return path.join(
    root,
    'environments/deployments/seeds',
    environment,
    'forwarding-tables',
    `${seedName(environment, id)}.json`,
  );
}

export function readForwardingTableSeed(
  environment: string,
  id: string,
): { seed: ForwardingTableSeed; sha256: string } {
  const file = forwardingTableSeedFile(environment, id);
  requireValue(existsSync(file), `missing checked-in forwarding-table seed: ${file}`);
  const bytes = readFileSync(file);
  return { seed: parseForwardingTableSeedDocument(parseJson(bytes, 'forwarding-table seed')), sha256: sha256(bytes) };
}

export type ForwardingRow = { bridge: string; token: string; portal: string; intents: RowIntents };

export type ForwardingTableBody = Json & {
  owner: string;
  rollupVersion: string;
  // The table address. A new row keeps it, so the deposit addresses of the users do not move.
  table: string;
  // The constructor's beneficiary, so it is fixed for the ID; `beneficiary` is the current one.
  initialBeneficiary: string;
  beneficiary: string;
  rows: Record<string, ForwardingRow>;
  calls: Json;
};

export type ForwardingTableReceipt = UnitRecord<ForwardingTableBody>;

export function bridgeRole(key: string): string {
  return `bridge:${key}`;
}

function parseRows(value: unknown): Record<string, ForwardingRow> {
  const rows = record(value, 'forwarding-table rows');
  requireValue(Object.keys(rows).length > 0, 'a forwarding table lists at least one row');
  return Object.fromEntries(
    Object.entries(rows).map(([key, item]) => {
      requireValue(rowKeyPattern.test(key), `invalid forwarding-table row key: ${key}`);
      const r = record(item, `row ${key}`);
      return [
        key,
        {
          bridge: parseUnitId('bridge', r.bridge, `row ${key} bridge`),
          token: stringField(r.token, `row ${key} token`, address).toLowerCase(),
          portal: stringField(r.portal, `row ${key} Portal`, address).toLowerCase(),
          intents: parseIntents(r.intents, `row ${key} intents`),
        },
      ];
    }),
  );
}

// The table that routes the sweeps of every SIPA on it, for one rollup version. The owner, the rollup version and the
// first beneficiary are constructor inputs, so they are fixed for the ID, and so is the table address. A revision can
// add a row, add an intent to a row, or change the beneficiary. The table is append-only, so a listed row keeps its
// Portal and the fees of its intents; a new Portal or a new fee for a listed token needs a new table ID. The table
// needs only its bridges; name-core approves it and holds the deposit subsidy of each row.
export const forwardingTableUnit: UnitSpec<ForwardingTableBody> = {
  kind: 'forwardingTable',
  stages: ['deployed'],
  anchoredBy: [],
  fixed: body => ({
    owner: body.owner,
    rollupVersion: body.rollupVersion,
    initialBeneficiary: body.initialBeneficiary,
    table: body.table,
  }),
  facts: ({ sourceCommit: _commit, plans: _plans, observed: _observed, rowTxHashes: _txs, ...facts }) => facts,
  parseBody: (r, { requires }) => {
    const rows = parseRows(r.rows);
    for (const [key, row] of Object.entries(rows)) {
      const upstream = requireDependency(requires, bridgeRole(key), 'bridge', 'identity');
      requireValue(upstream.id === row.bridge, `requires.${bridgeRole(key)} is not the bridge of row ${key}`);
    }
    const roles = Object.keys(rows).map(bridgeRole);
    requireValue(
      Object.keys(requires).every(role => roles.includes(role)),
      'a forwarding table requires only the bridges of its rows',
    );
    return {
      ...r,
      owner: stringField(r.owner, 'forwarding-table owner', address),
      rollupVersion: stringField(r.rollupVersion, 'forwarding-table rollup version', rollupVersionPattern),
      table: stringField(r.table, 'forwarding table', address).toLowerCase(),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address).toLowerCase(),
      beneficiary: stringField(r.beneficiary, 'forwarding-table beneficiary', address).toLowerCase(),
      rows,
      calls: record(r.calls, 'recorded calls'),
    };
  },
};

export function readForwardingTable(store: Store, ref: unknown): ForwardingTableReceipt {
  return readRecord(store, forwardingTableUnit, ref);
}

// The bridge of each row, which must still have the identity the table recorded.
export function forwardingTableBridges(store: Store, table: ForwardingTableReceipt): Record<string, BridgeReceipt> {
  return Object.fromEntries(
    Object.keys(table.rows).map(key => {
      const upstream = table.requires[bridgeRole(key)]!;
      const bridge = readBridge(store, upstream.ref);
      requireValue(
        bridge.id === upstream.id && bridge.anchorSha256 === upstream.anchorSha256,
        `requires.${bridgeRole(key)} recorded another identity than ${bridge.id} has`,
      );
      return [key, bridge];
    }),
  );
}

// The row whose token is the registration fee token. Registrations settle in that token.
export function feeTokenRow(table: { rows: Record<string, { token: string }> }, feeToken: string): string {
  const keys = Object.entries(table.rows)
    .filter(([, row]) => row.token.toLowerCase() === feeToken.toLowerCase())
    .map(([key]) => key);
  requireValue(keys.length === 1, `the forwarding table does not list the fee token ${feeToken}`);
  return keys[0]!;
}

type Bridges = Record<string, { ref: CatalogRef; bridge: BridgeReceipt; token: string }>;

type Resolved = { bridges: Bridges; rollupVersion: string; l1ChainId: number; requires: Requires };

// The bridges that a table run serves. Every bridge is on one L1 and one L2, and every row has its own token.
export function resolveForwardingTable(store: Store, bridgeRefs: Record<string, CatalogRef>): Resolved {
  requireValue(Object.keys(bridgeRefs).length > 0, 'a forwarding table needs at least one bridge');
  const bridges: Bridges = {};
  for (const [key, ref] of Object.entries(bridgeRefs)) {
    requireValue(rowKeyPattern.test(key), `invalid forwarding-table row key: ${key}`);
    const bridge = readBridge(store, ref);
    requireCurrentRevision(
      store,
      bridgeUnit,
      bridge.id,
      ref,
      `bridge ${bridge.id} reference is not its current revision`,
    );
    const token = parseSeed(store.fetch(bridge.seed)).underlyingAddress.toLowerCase();
    bridges[key] = { ref, bridge, token };
  }
  const all = Object.values(bridges);
  const chains = new Set(all.map(item => `${item.bridge.l1ChainId}/${item.bridge.l1GenesisHash.toLowerCase()}`));
  requireValue(chains.size === 1, 'the bridges of a forwarding table are on more than one L1 chain');
  const versions = new Set(all.map(item => item.bridge.rollupVersion));
  requireValue(versions.size === 1, 'the bridges of a forwarding table are on more than one rollup version');
  const tokens = all.map(item => item.token);
  requireValue(new Set(tokens).size === tokens.length, 'two rows of a forwarding table have the same token');
  const ids = all.map(item => item.bridge.id);
  requireValue(new Set(ids).size === ids.length, 'two rows of a forwarding table name the same bridge');
  return {
    bridges,
    rollupVersion: [...versions][0]!,
    l1ChainId: all[0]!.bridge.l1ChainId,
    requires: Object.fromEntries(
      Object.entries(bridges).map(([key, item]) => [bridgeRole(key), dependency('identity', item.ref, item.bridge)]),
    ),
  };
}

export function requireLive(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs: ${String(actual)}`);
}

// A table uses the selected bridges directly. Their Portals are verified by their owning modules.
export function forwardingTableInputs(
  environment: string,
  id: string,
  owner: string,
  rollupVersion: string,
  bridges: Record<string, Awaited<ReturnType<typeof bridgeInputs>>>,
  store: Store,
) {
  parseUnitId('forwardingTable', id);
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  const rows = Object.fromEntries(
    Object.keys(seed.rows)
      .sort()
      .map(key => {
        const bridge = bridges[key];
        requireValue(bridge, `forwarding-table row ${key} has no selected bridge`);
        requireValue(bridge.document.deployment.rollupVersion === rollupVersion, `row ${key} serves another L2`);
        return [
          key,
          {
            bridge: bridge.id,
            token: bridge.variables.underlyingAddress,
            portal: bridge.variables.portal,
            intents: seed.rows[key]!.intents,
          },
        ];
      }),
  );
  requireValue(
    new Set(Object.values(rows).map(row => row.token.toLowerCase())).size === Object.keys(rows).length,
    'two rows of a forwarding table have the same token',
  );
  requireValue(
    new Set(Object.values(rows).map(row => row.bridge)).size === Object.keys(rows).length,
    'two rows of a forwarding table name the same bridge',
  );
  const current = readCurrent(store, forwardingTableUnit, id);
  // Lowercase, as the record gives it. Etherplan hashes the text of an input, so each run must give the same text.
  const beneficiary = bridges[seed.beneficiaryRow]!.fpcFunder.toLowerCase();
  const initialBeneficiary = current?.record.initialBeneficiary ?? beneficiary;
  requireAnchor(
    forwardingTableUnit,
    current,
    { owner, rollupVersion, initialBeneficiary, table: current?.record.table ?? zeroAddress } as ForwardingTableBody,
    {},
  );
  requireAppendOnly(current?.record.rows ?? {}, rows);
  return {
    id,
    seed,
    rows,
    rowPlans: planForwardingRows(rows, current?.record.rows ?? {}),
    variables: {
      mixer: etherplanMixer(environment, 'forwardingTable', id),
      owner,
      initialBeneficiary,
      previousBeneficiary: current?.record.calls.setBeneficiary ?? zeroAddress,
      beneficiaryBridge: seed.beneficiaryRow,
    },
    evidence: { id, seed, seedSha256, previous: current?.ref ?? null, initialBeneficiary, beneficiary },
  };
}

export function planForwardingRows(
  rows: Record<string, { token: string; portal: string; intents: RowIntents }>,
  current: Record<string, LiveRow>,
) {
  requireAppendOnly(current, rows);
  return Object.fromEntries(
    Object.entries(rows).map(([key, row]) => {
      const before = current[key] ?? emptyRow;
      const added = addedIntents(key, before, row);
      const create = before.portal.toLowerCase() === zeroAddress;
      return [
        key,
        {
          token: row.token,
          create,
          write: Object.keys(added).length > 0,
          intents: intentNames
            .filter(name => added[name])
            .map(name => [intentNumbers[name], added[name]!.beneficiaryFee, added[name]!.sweepTip]),
          beforePortal: before.portal,
          checks: Object.fromEntries(
            intentNames.map(name => [
              name,
              {
                read: !before.intents[name],
                listed: row.intents[name] !== undefined,
                beneficiaryFee: row.intents[name]?.beneficiaryFee ?? '0',
                sweepTip: row.intents[name]?.sweepTip ?? '0',
                before: {
                  error: create ? 'ForwardingTable__TokenNotListed' : 'ForwardingTable__IntentNotListed',
                  args: create ? [row.token] : [row.token, intentNumbers[name]],
                },
              },
            ]),
          ),
        },
      ];
    }),
  );
}

const tableAbi = parseAbi([
  'struct IntentFees { uint8 intent; uint128 beneficiaryFee; uint128 sweepTip; }',
  'function $rows(address token) view returns (address portal)',
  'function rowFor(address token, uint8 intent) view returns (address portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip)',
]);

type LiveRow = { portal: string; intents: RowIntents };

function isRevert(error: unknown): boolean {
  return error instanceof BaseError && Boolean(error.walk(cause => cause instanceof ContractFunctionRevertedError));
}

// The row that the table holds for a token now: its Portal, or zero, and the fees of each intent it lists.
export async function readLiveRow(client: PublicClient, table: Address, token: Address): Promise<LiveRow> {
  const portal = await client.readContract({ address: table, abi: tableAbi, functionName: '$rows', args: [token] });
  const intents: RowIntents = {};
  if (portal.toLowerCase() !== zeroAddress) {
    for (const name of intentNames) {
      try {
        const [, , beneficiaryFee, sweepTip] = await client.readContract({
          address: table,
          abi: tableAbi,
          functionName: 'rowFor',
          args: [token, intentNumbers[name]],
        });
        intents[name] = { sweepTip: sweepTip.toString(), beneficiaryFee: beneficiaryFee.toString() };
      } catch (error) {
        if (!isRevert(error)) throw error;
      }
    }
  }
  return { portal: portal.toLowerCase(), intents };
}

function canonicalIntents(intents: RowIntents): string {
  return JSON.stringify(intentNames.filter(name => intents[name]).map(name => [name, intents[name]]));
}

export function sameRow(a: LiveRow, b: LiveRow): boolean {
  return (
    a.portal.toLowerCase() === b.portal.toLowerCase() && canonicalIntents(a.intents) === canonicalIntents(b.intents)
  );
}

const emptyRow: LiveRow = { portal: zeroAddress, intents: {} };

// A SIPA on the table can hold any listed token, so the table is append-only: every row stays, and keeps its Portal
// and the fees of each listed intent. Any other change needs a new table ID.
function requireAppendOnly(current: Record<string, LiveRow>, next: Record<string, LiveRow>): void {
  const dropped = Object.keys(current).filter(key => !(key in next));
  requireValue(
    dropped.length === 0,
    `the forwarding table drops rows ${dropped.join(', ')}; removing a row is not supported`,
  );
  for (const [key, row] of Object.entries(current)) requireRowKept(key, row, next[key]!);
}

// The intents that `to` adds to the row `from`, which `to` must keep.
function addedIntents(key: string, from: LiveRow, to: LiveRow): RowIntents {
  if (from.portal.toLowerCase() === zeroAddress) return to.intents;
  requireRowKept(key, from, to);
  return Object.fromEntries(
    intentNames.filter(name => to.intents[name] && !from.intents[name]).map(name => [name, to.intents[name]!]),
  ) as RowIntents;
}

function requireRowKept(key: string, from: LiveRow, to: LiveRow): void {
  requireValue(
    from.portal.toLowerCase() === to.portal.toLowerCase(),
    `row ${key} moves from Portal ${from.portal} to ${to.portal}; a listed row keeps its Portal, so a new bridge ` +
      'needs a new forwarding table ID',
  );
  for (const name of intentNames.filter(name => from.intents[name])) {
    const listed = from.intents[name]!;
    const next = to.intents[name];
    requireValue(
      next?.sweepTip === listed.sweepTip && next.beneficiaryFee === listed.beneficiaryFee,
      `row ${key} changes or drops intent ${name} (listed ${JSON.stringify(listed)}, now ` +
        `${JSON.stringify(next ?? null)}); a listed intent keeps its fees, so a new fee needs a new forwarding table ID`,
    );
  }
}

// Publishes one forwarding table of the completed root. `evidence` is the table's evidence of prepare_root_inputs,
// `bridges` has the bridge revisions that this run published, by row key, and `unit` is the result of the table's
// module. `rowTxHashes` has the settled root transactions of its row calls.
export async function publishForwardingTable(input: {
  bucket: string;
  environment: string;
  sourceCommit: string;
  evidence: Json;
  owner: string;
  bridges: Record<string, CatalogRef>;
  unit: UnitResult;
  rowTxHashes: Json;
}): Promise<CatalogRef> {
  const { bucket, environment, evidence } = input;
  const id = parseUnitId('forwardingTable', evidence.id);
  const store = s3Store(bucket, environment);
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  requireValue(seedSha256 === evidence.seedSha256, 'forwarding-table seed changed since preparation');
  const resolved = resolveForwardingTable(
    store,
    Object.fromEntries(
      Object.keys(seed.rows).map(key => {
        const ref = input.bridges[key];
        requireValue(ref, `forwarding-table row ${key} has no published bridge`);
        return [key, ref];
      }),
    ),
  );
  const current = readCurrent(store, forwardingTableUnit, id);
  const expected =
    evidence.previous === null ? null : parseRevisionRef(evidence.previous, environment, 'forwardingTable').ref;
  requireValue(sameRef(current?.ref, expected), 'forwarding-table current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const table = unitResource(input.unit, 'contract', 'forwardingTable').address.toLowerCase();
  requireValue(
    !current || current.record.table === table,
    `the forwarding table moved from ${current?.record.table} to ${table}; it is fixed for ${id}`,
  );
  const owner = stringField(input.owner, 'owner', address);
  const beneficiary = forwardingTableBeneficiary(seed, resolved.bridges);
  const rows: Record<string, ForwardingRow> = Object.fromEntries(
    Object.entries(resolved.bridges).map(([key, { bridge, token }]) => [
      key,
      { bridge: bridge.id, token, portal: bridge.portal.toLowerCase(), intents: seed.rows[key]!.intents },
    ]),
  );
  const receipt = {
    stage: 'deployed',
    requires: resolved.requires,
    sourceCommit: input.sourceCommit,
    owner,
    rollupVersion: resolved.rollupVersion,
    table,
    initialBeneficiary: stringField(evidence.initialBeneficiary, 'initial beneficiary', address).toLowerCase(),
    beneficiary,
    seed,
    seedSha256,
    rows,
    calls: { setBeneficiary: beneficiary },
    rowTxHashes: { ...record(current?.record.rowTxHashes ?? {}, 'row transaction hashes'), ...input.rowTxHashes },
  };
  // A table that would publish nothing keeps its current revision. The table of a new revision is read on the chain
  // first, and the record names the block of that read.
  const unchanged = unchangedRevision(store, forwardingTableUnit, id, receipt, { expected });
  if (unchanged) return unchanged;
  const client = createPublicClient({ transport: http(rpc) });
  requireLive(liveCall(rpc, table, 'owner()(address)'), owner, 'forwarding-table owner');
  requireLive(
    liveCall(rpc, table, 'ROLLUP_VERSION()(uint256)').split(' ')[0],
    resolved.rollupVersion,
    'table rollup version',
  );
  requireLive(liveCall(rpc, table, '$beneficiary()(address)'), beneficiary, 'table beneficiary');
  for (const [key, row] of Object.entries(rows)) {
    const live = await readLiveRow(client, table as Address, row.token as Address);
    requireValue(
      sameRow(live, { portal: row.portal, intents: row.intents }),
      `row ${key} on chain differs from the seed`,
    );
  }
  const observed = { block: run('cast', ['block-number', '--rpc-url', rpc]).stdout.trim() };
  return publishRevision(store, forwardingTableUnit, id, { ...receipt, observed }, { expected }).ref;
}
