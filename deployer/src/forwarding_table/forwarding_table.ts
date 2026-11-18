import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { type BridgeReceipt, bridgeUnit, readBridge } from '../bridge/bridge_receipt.js';
import { parseSeed } from '../bridge/parse_bridge_seed.js';
import {
  address,
  bytes32,
  cleanCommit,
  parseJson,
  record,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { environmentName, rollupVersionPattern } from '../lib/environment.js';
import { waitForReceipt } from '../lib/l1_receipt.js';
import { type CatalogRef, fetchCatalogBytes, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
import { seedName } from '../lib/seed_name.js';
import { parseUnitId } from '../lib/unit_id.js';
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

function bridgeRefsFile(file: string, environment: string): Record<string, CatalogRef> {
  const value = record(parseJson(readFileSync(file), file), 'bridge references');
  return Object.fromEntries(
    Object.entries(value).map(([key, ref]) => [key, parseRevisionRef(ref, environment, 'bridge').ref]),
  );
}

export function requireLive(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs: ${String(actual)}`);
}

// prepare_forwarding_table BRIDGE_REFS_JSON BUCKET ENVIRONMENT FORWARDING_TABLE_ID OUTPUT_DIR
// BRIDGE_REFS_JSON maps each row key to the bridge reference of that row.
export function forwardingTableVariables(
  chainId: number,
  owner: string,
  rollupVersion: string,
  initialBeneficiary: string,
  beneficiary: string,
  seed: ForwardingTableSeed,
  bindings: Record<string, { token: string; portal: string }>,
) {
  return {
    chainId,
    owner,
    rollupVersion,
    initialBeneficiary,
    beneficiary,
    initialRows: Object.keys(seed.rows)
      .sort()
      .map(key => {
        const binding = bindings[key];
        requireValue(binding, `table row ${key} has no bridge binding`);
        return [
          binding.token,
          binding.portal,
          intentNames
            .filter(name => seed.rows[key]!.intents[name])
            .map(name => {
              const fees = seed.rows[key]!.intents[name]!;
              return [intentNumbers[name], fees.beneficiaryFee, fees.sweepTip];
            }),
        ];
      }),
  };
}

export function prepareForwardingTable(args: string[]): void {
  const [bridgesFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    bridgesFile && bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_forwarding_table BRIDGE_REFS_JSON BUCKET ENVIRONMENT FORWARDING_TABLE_ID OUTPUT_DIR',
  );
  parseUnitId('forwardingTable', id);
  const store = s3Store(bucket, environment);
  const resolved = resolveForwardingTable(store, bridgeRefsFile(bridgesFile, environment));
  const { bridges, rollupVersion } = resolved;
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  const keys = Object.keys(seed.rows).sort();
  requireValue(
    JSON.stringify(keys) === JSON.stringify(Object.keys(bridges).sort()),
    `the forwarding-table seed rows (${keys.join(', ')}) differ from the bridges of the run ` +
      `(${Object.keys(bridges).sort().join(', ')})`,
  );
  // The name owner owns the table, as it owns the name contracts that approve it.
  const owner = nameOwner(environment);
  const current = readCurrent(store, forwardingTableUnit, id);
  const beneficiary = forwardingTableBeneficiary(seed, bridges);
  const initialBeneficiary = current?.record.initialBeneficiary ?? beneficiary;
  requireAnchor(
    forwardingTableUnit,
    current,
    { owner, rollupVersion, initialBeneficiary, table: current?.record.table ?? zeroAddress } as ForwardingTableBody,
    resolved.requires,
  );
  requireAppendOnly(
    current?.record.rows ?? {},
    Object.fromEntries(
      Object.entries(seed.rows).map(([key, row]) => [
        key,
        { portal: bridges[key]!.bridge.portal, intents: row.intents },
      ]),
    ),
  );
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  requireLive(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim(), resolved.l1ChainId, 'L1 chain ID');
  for (const [key, { bridge, token }] of Object.entries(bridges)) {
    requireLive(liveCodeHash(bridge.portal, rpc), bridge.portalDeployment.codeHash, `row ${key} Portal code hash`);
    requireLive(liveCall(rpc, bridge.portal, 'UNDERLYING()(address)'), token, `row ${key} Portal underlying`);
    requireLive(
      liveCall(rpc, bridge.portal, 'ROLLUP_VERSION()(uint256)').split(' ')[0],
      rollupVersion,
      `row ${key} Portal rollup version`,
    );
  }
  writeFileSync(
    path.join(directory, 'forwarding-table.ethpvars'),
    ethpvars(
      forwardingTableVariables(
        resolved.l1ChainId,
        owner,
        rollupVersion,
        initialBeneficiary,
        beneficiary,
        seed,
        Object.fromEntries(
          Object.entries(bridges).map(([key, item]) => [key, { token: item.token, portal: item.bridge.portal }]),
        ),
      ),
    ),
    { mode: 0o600 },
  );
  // The values the repoint calls left at the last publish; a repoint must start from them.
  writeJson(path.join(directory, 'forwarding-table-calls.json'), current?.record.calls ?? {});
  writeJson(path.join(directory, 'forwarding-table-selection.json'), {
    bridges: Object.fromEntries(Object.entries(bridges).map(([key, item]) => [key, item.ref])),
    requires: resolved.requires,
    owner,
    rollupVersion,
    initialBeneficiary,
    seed,
    seedSha256,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
  });
  console.log(
    JSON.stringify(
      {
        workspace: `${environment}__${id}`,
        rows: Object.fromEntries(keys.map(key => [key, bridges[key]!.bridge.id])),
      },
      null,
      2,
    ),
  );
}

const tableAbi = parseAbi([
  'struct IntentFees { uint8 intent; uint128 beneficiaryFee; uint128 sweepTip; }',
  'function $rows(address token) view returns (address portal)',
  'function rowFor(address token, uint8 intent) view returns (address portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip)',
  'function addRow(address token, address portal, IntentFees[] intents)',
  'function addIntents(address token, IntentFees[] intents)',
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

export type RowWrite = { key: string; token: string; target: LiveRow; recorded: LiveRow | undefined };

// Adds each row or intent that the target has and the table does not. A row must still hold what the current receipt
// recorded (or nothing, for a new row); anything else changed outside the deployer. Returns the transaction of each
// written row.
export async function writeRows(
  client: PublicClient,
  wallet: WalletClient,
  table: Address,
  rows: RowWrite[],
): Promise<Record<string, string>> {
  const account = wallet.account!;
  const txHashes: Record<string, string> = {};
  for (const { key, token, target, recorded } of rows) {
    const live = await readLiveRow(client, table, token as Address);
    if (sameRow(live, target)) continue;
    const expected = recorded ?? emptyRow;
    requireValue(
      sameRow(live, expected),
      `row ${key} holds ${JSON.stringify(live)}, not the ${JSON.stringify(expected)} the current receipt recorded; ` +
        'it changed outside the deployer',
    );
    const added = addedIntents(key, live, target);
    const intents = intentNames
      .filter(name => added[name])
      .map(name => ({
        intent: intentNumbers[name],
        beneficiaryFee: BigInt(added[name]!.beneficiaryFee),
        sweepTip: BigInt(added[name]!.sweepTip),
      }));
    // A new token gets its row; a listed token gets only the intents it lacks.
    const listed = live.portal.toLowerCase() !== zeroAddress;
    let hash: Hex;
    if (listed) {
      const request = {
        address: table,
        abi: tableAbi,
        functionName: 'addIntents',
        args: [token as Address, intents],
      } as const;
      await client.simulateContract({ ...request, account });
      hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    } else {
      const request = {
        address: table,
        abi: tableAbi,
        functionName: 'addRow',
        args: [token as Address, target.portal as Address, intents],
      } as const;
      await client.simulateContract({ ...request, account });
      hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    }
    const receipt = await waitForReceipt(client, hash);
    requireValue(receipt.status === 'success', `${listed ? 'addIntents' : 'addRow'} for row ${key} failed: ${hash}`);
    requireValue(sameRow(await readLiveRow(client, table, token as Address), target), `row ${key} did not update`);
    txHashes[key] = hash;
    console.error(`Row ${key}: ${token} -> ${target.portal} (${hash})`);
  }
  return txHashes;
}

// set_forwarding_rows OUTPUT_DIR BUCKET ENVIRONMENT FORWARDING_TABLE_ID: adds each row or intent of the seed that the
// table lacks.
export async function setForwardingRows(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: set_forwarding_rows OUTPUT_DIR BUCKET ENVIRONMENT FORWARDING_TABLE_ID',
  );
  const selection = readJson(path.join(directory, 'forwarding-table-selection.json'), 'forwarding-table selection');
  if (selection.previous === null) {
    writeJson(path.join(directory, 'forwarding-table-rows.json'), { txHashes: {} });
    return;
  }
  const store = s3Store(bucket, environment);
  const current = readCurrent(store, forwardingTableUnit, id);
  const expected =
    selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'forwardingTable').ref;
  requireValue(sameRef(current?.ref, expected), 'forwarding-table current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('forwarding-table', `${environment}__${id}`, rpc);
  const table = contractAddress(release, 'forwardingTable') as Address;
  const seed = parseForwardingTableSeedDocument(selection.seed);
  const bridges = record(selection.bridges, 'selected bridges');
  const client = createPublicClient({ transport: http(rpc) });
  const account = privateKeyToAccount(stringField(process.env.OWNER_PRIVATE_KEY, 'OWNER_PRIVATE_KEY', bytes32) as Hex);
  requireValue(
    account.address.toLowerCase() === stringField(selection.owner, 'owner', address).toLowerCase(),
    'OWNER_PRIVATE_KEY is not the forwarding-table owner',
  );
  const chainId = await client.getChainId();
  const wallet = createWalletClient({
    account,
    chain: {
      id: chainId,
      name: `chain-${chainId}`,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
    },
    transport: http(rpc),
  });
  const rows = Object.keys(seed.rows)
    .sort()
    .map(key => {
      const bridge = readBridge(store, parseRevisionRef(bridges[key], environment, 'bridge').ref);
      const token = parseSeed(store.fetch(bridge.seed)).underlyingAddress.toLowerCase();
      const recordedRow = current?.record.rows[key];
      return {
        key,
        token,
        target: { portal: bridge.portal.toLowerCase(), intents: seed.rows[key]!.intents },
        recorded: recordedRow ? { portal: recordedRow.portal, intents: recordedRow.intents } : undefined,
      };
    });
  const started = Date.now();
  const txHashes = await writeRows(client, wallet, table, rows);
  const { saveReceiptWaits } = await import('../etherplan/receipt_waits.js');
  saveReceiptWaits(
    'forwarding-table',
    `${environment}__${id}`,
    'script',
    Object.keys(txHashes).length,
    Date.now() - started,
  );
  writeJson(path.join(directory, 'forwarding-table-rows.json'), { txHashes });
  console.log(JSON.stringify({ table, txHashes }, null, 2));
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
  const resolved = resolveForwardingTable(
    store,
    Object.fromEntries(
      Object.entries(record(selection.bridges, 'selected bridges')).map(([key, ref]) => [
        key,
        parseRevisionRef(ref, environment, 'bridge').ref,
      ]),
    ),
  );
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  requireValue(seedSha256 === selection.seedSha256, 'forwarding-table seed changed since preparation');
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
  const beneficiary = forwardingTableBeneficiary(seed, resolved.bridges);
  const client = createPublicClient({ transport: http(rpc) });
  requireLive(liveCall(rpc, table, 'owner()(address)'), owner, 'forwarding-table owner');
  requireLive(
    liveCall(rpc, table, 'ROLLUP_VERSION()(uint256)').split(' ')[0],
    resolved.rollupVersion,
    'table rollup version',
  );
  requireLive(liveCall(rpc, table, '$beneficiary()(address)'), beneficiary, 'table beneficiary');
  const rows: Record<string, ForwardingRow> = {};
  for (const [key, { bridge, token }] of Object.entries(resolved.bridges)) {
    const live = await readLiveRow(client, table as Address, token as Address);
    requireValue(
      sameRow(live, { portal: bridge.portal, intents: seed.rows[key]!.intents }),
      `row ${key} on chain differs from the seed`,
    );
    rows[key] = { bridge: bridge.id, token, portal: bridge.portal.toLowerCase(), intents: seed.rows[key]!.intents };
  }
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
  const rowsOutput = path.join(directory, 'forwarding-table-rows.json');
  const receipt = {
    stage: 'deployed',
    requires: resolved.requires,
    sourceCommit,
    owner,
    rollupVersion: resolved.rollupVersion,
    table,
    initialBeneficiary: stringField(selection.initialBeneficiary, 'initial beneficiary', address).toLowerCase(),
    beneficiary,
    seed,
    seedSha256,
    rows,
    calls: { setBeneficiary: beneficiary },
    rowTxHashes: existsSync(rowsOutput)
      ? record(readJson(rowsOutput, 'row transactions').txHashes, 'row transactions')
      : {},
    plans,
    observed: { block: run('cast', ['block-number', '--rpc-url', rpc]).stdout.trim() },
  };
  const { ref, record: published } = publishRevision(store, forwardingTableUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'forwarding-table-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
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
