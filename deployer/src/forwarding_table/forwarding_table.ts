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
import { address, bytes32, cleanCommit, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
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
  requireAnchor,
  requireDependency,
  readRecord,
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
import { type NameCoreReceipt, nameCoreRowKeys, nameCoreSeed, nameCoreSipaFactories, readNameCore } from '../names/name_core.js';
import { type RowBridges, bridgeRefsFile, bridgeRole, resolveRowBridges, rowKeyPattern } from '../names/row_bridges.js';
import { type SipaFactories, type SipaType, sipaTypes } from '../names/sipa_factories.js';

export { bridgeRole, rowKeyPattern };

type Json = Record<string, unknown>;
const decimal = /^(0|[1-9][0-9]*)$/;

export type FactoryFees = { sweepTip: string; beneficiaryFee: string };
// The fees of a row by SIPA type. A seed lists them so, and the table lists them for name-core's factory of each type.
export type TypeFees = Partial<Record<SipaType, FactoryFees>>;
// `beneficiaryRow` names the row whose bridge's FPC funder is the table beneficiary. The FPC funder converts only its
// bridge's token, so only that row can charge a beneficiary fee.
export type ForwardingTableSeed = { beneficiaryRow: string; rows: Record<string, { factories: TypeFees }> };

function parseFees(value: unknown, what: string): FactoryFees {
  const f = record(value, what);
  requireValue(
    Object.keys(f).length === 2 && 'sweepTip' in f && 'beneficiaryFee' in f,
    `${what} must contain only sweepTip and beneficiaryFee`,
  );
  const sweepTip = stringField(f.sweepTip, `${what}.sweepTip`, decimal);
  const beneficiaryFee = stringField(f.beneficiaryFee, `${what}.beneficiaryFee`, decimal);
  requireValue(BigInt(sweepTip) > 0n, `${what}.sweepTip must be positive`);
  requireValue(BigInt(sweepTip) < 2n ** 128n && BigInt(beneficiaryFee) < 2n ** 128n, `${what} fees must fit in 128 bits`);
  return { sweepTip, beneficiaryFee };
}

function parseTypeFees(value: unknown, what: string): TypeFees {
  const raw = record(value, what);
  requireValue(Object.keys(raw).length > 0, `${what} must list at least one SIPA type`);
  return Object.fromEntries(
    Object.entries(raw).map(([name, fees]) => {
      requireValue((sipaTypes as string[]).includes(name), `${what} has an unknown SIPA type: ${name}`);
      return [name, parseFees(fees, `${what}.${name}`)];
    }),
  ) as TypeFees;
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
        requireValue(Object.keys(r).length === 1 && 'factories' in r, `row ${key} must contain only factories`);
        const factories = parseTypeFees(r.factories, `row ${key} factories`);
        requireValue(
          key === beneficiaryRow || Object.values(factories).every(fees => BigInt(fees.beneficiaryFee) === 0n),
          `row ${key} charges a beneficiary fee, but only the beneficiary row ${beneficiaryRow} can`,
        );
        return [key, { factories }];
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
  return path.join(root, 'environments/deployments/seeds', environment, 'forwarding-tables', `${seedName(environment, id)}.json`);
}

export function readForwardingTableSeed(environment: string, id: string): { seed: ForwardingTableSeed; sha256: string } {
  const file = forwardingTableSeedFile(environment, id);
  requireValue(existsSync(file), `missing checked-in forwarding-table seed: ${file}`);
  const bytes = readFileSync(file);
  return { seed: parseForwardingTableSeedDocument(parseJson(bytes, 'forwarding-table seed')), sha256: sha256(bytes) };
}

// The fees of each SIPA factory that a row lists, by factory address, with the SIPA type of the factory.
export type ListedFactory = FactoryFees & { sipaType: SipaType };
export type ListedFactories = Record<string, ListedFactory>;

function parseListedFactories(value: unknown, what: string): ListedFactories {
  const raw = record(value, what);
  requireValue(Object.keys(raw).length > 0, `${what} must list at least one SIPA factory`);
  return Object.fromEntries(
    Object.entries(raw).map(([factory, listed]) => {
      stringField(factory, `${what} factory`, address);
      const { sipaType, ...fees } = record(listed, `${what}.${factory}`);
      requireValue((sipaTypes as unknown[]).includes(sipaType), `${what}.${factory} has an unknown SIPA type`);
      return [factory.toLowerCase(), { sipaType: sipaType as SipaType, ...parseFees(fees, `${what}.${factory}`) }];
    }),
  );
}

export type ForwardingRow = { bridge: string; token: string; portal: string; factories: ListedFactories };

export type ForwardingTableBody = Json & {
  owner: string;
  rollupVersion: string;
  // The table address. A new row keeps it, so the deposit addresses of the users do not move.
  table: string;
  // The constructor's beneficiary, so it is fixed for the ID; `beneficiary` is the current one.
  initialBeneficiary: string;
  beneficiary: string;
  // The Resolver that approves the table, so that it predicts deposit addresses on it.
  resolver: string;
  rows: Record<string, ForwardingRow>;
  calls: Json;
};

export type ForwardingTableReceipt = UnitRecord<ForwardingTableBody>;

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
          factories: parseListedFactories(r.factories, `row ${key} factories`),
        },
      ];
    }),
  );
}

// The table that routes the sweeps of every SIPA on it, for one rollup version. The owner, the rollup version and the
// first beneficiary are constructor inputs, so they are fixed for the ID, and so is the table address. A row keys its
// fees by SIPA factory, so the table follows the exact name-core revision that deployed the factories, and approves
// itself on that name-core's Resolver. A revision can add a row, add a factory to a row, or change the beneficiary.
// The table is append-only, so a listed row keeps its Portal and the fees of each listed factory; a new Portal or a
// new fee for a listed factory needs a new table ID. A new factory of a SIPA type gets the seed's fees of that type.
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
    requireDependency(requires, 'nameCore', 'nameCore', 'exact');
    const roles = [...Object.keys(rows).map(bridgeRole), 'nameCore'];
    requireValue(
      Object.keys(requires).every(role => roles.includes(role)),
      'a forwarding table requires only the bridges of its rows and its name-core',
    );
    return {
      ...r,
      owner: stringField(r.owner, 'forwarding-table owner', address),
      rollupVersion: stringField(r.rollupVersion, 'forwarding-table rollup version', rollupVersionPattern),
      table: stringField(r.table, 'forwarding table', address).toLowerCase(),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address).toLowerCase(),
      beneficiary: stringField(r.beneficiary, 'forwarding-table beneficiary', address).toLowerCase(),
      resolver: stringField(r.resolver, 'approving Resolver', address).toLowerCase(),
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

// The fees that a factory-keyed row charges for the SIPAs of one factory.
export function rowFees(row: ForwardingRow, factory: string): FactoryFees | undefined {
  const listed = row.factories[factory.toLowerCase()];
  return listed && { sweepTip: listed.sweepTip, beneficiaryFee: listed.beneficiaryFee };
}

type Resolved = {
  nameCore: NameCoreReceipt;
  sipaFactories: SipaFactories;
  bridges: RowBridges;
  rollupVersion: string;
  l1ChainId: number;
  requires: Requires;
};

// The name-core and the bridges that a table run serves. Name-core binds the bridge of each row, because it holds the
// deposit subsidy of each row, so the table rows are name-core's rows.
export function resolveForwardingTable(
  store: Store,
  nameCoreRef: CatalogRef,
  bridgeRefs: Record<string, CatalogRef>,
): Resolved {
  const nameCore = readNameCore(store, nameCoreRef);
  const sipaFactories = nameCoreSipaFactories(nameCore);
  const resolved = resolveRowBridges(store, bridgeRefs);
  requireValue(
    JSON.stringify(nameCoreRowKeys(nameCore)) === JSON.stringify(Object.keys(resolved.bridges).sort()),
    `the rows (${Object.keys(resolved.bridges).sort().join(', ')}) differ from the rows of name-core ${nameCore.id} ` +
      `(${nameCoreRowKeys(nameCore).join(', ')})`,
  );
  for (const [key, { bridge }] of Object.entries(resolved.bridges))
    requireValue(
      sameIdentity(nameCore.requires[bridgeRole(key)], bridge),
      `name-core ${nameCore.id} binds another bridge for row ${key} than ${bridge.id}`,
    );
  return {
    nameCore,
    sipaFactories,
    bridges: resolved.bridges,
    rollupVersion: resolved.rollupVersion,
    l1ChainId: resolved.l1ChainId,
    requires: { nameCore: dependency('exact', nameCoreRef, nameCore), ...resolved.requires },
  };
}

export function requireLive(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs: ${String(actual)}`);
}

// The row that a run writes: what the table lists, and name-core's factory of each SIPA type that the seed row lists,
// with the seed's fees. A listed factory keeps its fees, so a new fee for it needs a new table ID.
export function targetRow(
  key: string,
  listed: ListedFactories,
  seed: TypeFees,
  sipaFactories: SipaFactories,
): ListedFactories {
  const target: ListedFactories = { ...listed };
  for (const type of sipaTypes) {
    const fees = seed[type];
    if (!fees) continue;
    const factory = sipaFactories[type].toLowerCase();
    const existing = listed[factory];
    requireValue(
      !existing || (existing.sweepTip === fees.sweepTip && existing.beneficiaryFee === fees.beneficiaryFee),
      `row ${key} lists the ${type} SIPA factory ${factory} with ${JSON.stringify(rowFees({ factories: listed } as ForwardingRow, factory))}, ` +
        `but the seed sets ${JSON.stringify(fees)}; a listed factory keeps its fees, so a new fee needs a new forwarding table ID`,
    );
    target[factory] = { sipaType: type, ...fees };
  }
  return target;
}

// prepare_forwarding_table NAME_CORE_REF BRIDGE_REFS_JSON BUCKET ENVIRONMENT FORWARDING_TABLE_ID OUTPUT_DIR
// BRIDGE_REFS_JSON maps each row key to the bridge reference of that row.
export function prepareForwardingTable(args: string[]): void {
  const [nameCoreFile, bridgesFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    nameCoreFile && bridgesFile && bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_forwarding_table NAME_CORE_REF BRIDGE_REFS_JSON BUCKET ENVIRONMENT FORWARDING_TABLE_ID OUTPUT_DIR',
  );
  parseUnitId('forwardingTable', id);
  const store = s3Store(bucket, environment);
  const resolved = resolveForwardingTable(
    store,
    parseRevisionRef(parseJson(readFileSync(nameCoreFile), nameCoreFile), environment, 'nameCore').ref,
    bridgeRefsFile(bridgesFile, environment),
  );
  const { bridges, rollupVersion, nameCore, sipaFactories } = resolved;
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  const keys = Object.keys(seed.rows).sort();
  requireValue(
    JSON.stringify(keys) === JSON.stringify(Object.keys(bridges).sort()),
    `the forwarding-table seed rows (${keys.join(', ')}) differ from the bridges of the run ` +
      `(${Object.keys(bridges).sort().join(', ')})`,
  );
  // Registrations settle in the fee token, so its row takes registrations, and the registration fee pays its tip.
  const nameSeed = nameCoreSeed(nameCore);
  const feeKey = feeTokenRow(
    { rows: Object.fromEntries(Object.entries(bridges).map(([key, item]) => [key, { token: item.token }])) },
    nameSeed.feeTokenAddress,
  );
  const registration = seed.rows[feeKey]!.factories.registration;
  requireValue(registration, `row ${feeKey} has the fee token, so it must list registration`);
  requireValue(
    BigInt(nameSeed.registrationFee) >= BigInt(registration.sweepTip),
    `registration fee is below the registration sweep tip of row ${feeKey}`,
  );
  // The name owner owns the table, as it owns the name contracts and the Resolver that approves it.
  const owner = nameOwner(environment);
  requireValue(owner.toLowerCase() === nameCore.owner.toLowerCase(), 'NAME_OWNER is not the name-core owner');
  const current = readCurrent(store, forwardingTableUnit, id);
  const beneficiary = forwardingTableBeneficiary(seed, bridges);
  const initialBeneficiary = current?.record.initialBeneficiary ?? beneficiary;
  requireAnchor(
    forwardingTableUnit,
    current,
    { owner, rollupVersion, initialBeneficiary, table: current?.record.table ?? zeroAddress } as ForwardingTableBody,
    resolved.requires,
  );
  const rows = Object.fromEntries(
    keys.map(key => {
      const recorded = current?.record.rows[key];
      const portal = bridges[key]!.bridge.portal.toLowerCase();
      requireValue(
        !recorded || recorded.portal === portal,
        `row ${key} moves from Portal ${recorded?.portal} to ${portal}; a listed row keeps its Portal, so a new bridge ` +
          'needs a new forwarding table ID',
      );
      return [key, { portal, factories: targetRow(key, recorded?.factories ?? {}, seed.rows[key]!.factories, sipaFactories) }];
    }),
  );
  const dropped = Object.keys(current?.record.rows ?? {}).filter(key => !(key in rows));
  requireValue(dropped.length === 0, `the forwarding table drops rows ${dropped.join(', ')}; removing a row is not supported`);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  requireLive(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim(), resolved.l1ChainId, 'L1 chain ID');
  requireLive(liveCall(rpc, nameCore.contracts.resolver, 'owner()(address)'), owner, 'Resolver owner');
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
    ethpvars({ chainId: resolved.l1ChainId, owner, rollupVersion, initialBeneficiary, beneficiary }),
    { mode: 0o600 },
  );
  // The values the repoint calls left at the last publish; a repoint must start from them.
  writeJson(path.join(directory, 'forwarding-table-calls.json'), current?.record.calls ?? {});
  writeJson(path.join(directory, 'forwarding-table-selection.json'), {
    nameCore: resolved.requires.nameCore!.ref,
    resolver: nameCore.contracts.resolver.toLowerCase(),
    bridges: Object.fromEntries(Object.entries(bridges).map(([key, item]) => [key, item.ref])),
    requires: resolved.requires,
    owner,
    rollupVersion,
    initialBeneficiary,
    seed,
    seedSha256,
    rows,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
  });
  console.log(
    JSON.stringify(
      { workspace: `${environment}__${id}`, rows: Object.fromEntries(keys.map(key => [key, bridges[key]!.bridge.id])) },
      null,
      2,
    ),
  );
}

const tableAbi = parseAbi([
  'struct FactoryFees { address sipaFactory; uint128 beneficiaryFee; uint128 sweepTip; }',
  'function $rows(address token) view returns (address portal)',
  'function rowFor(address token, address sipaFactory) view returns (address portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip)',
  'function addRow(address token, address portal, FactoryFees[] factories)',
  'function addFactories(address token, FactoryFees[] factories)',
]);

const resolverAbi = parseAbi([
  'function approvedTable(address table) view returns (bool)',
  'function approveTable(address table)',
]);

// The fees of each listed factory, by factory address.
export type LiveRow = { portal: string; factories: Record<string, FactoryFees> };

function isRevert(error: unknown): boolean {
  return error instanceof BaseError && Boolean(error.walk(cause => cause instanceof ContractFunctionRevertedError));
}

async function readPortal(client: PublicClient, table: Address, token: Address): Promise<string> {
  return (await client.readContract({ address: table, abi: tableAbi, functionName: '$rows', args: [token] })).toLowerCase();
}

// The fees of one key of a row, or undefined when the row does not list it.
async function readFees(
  read: () => Promise<readonly [unknown, unknown, bigint, bigint]>,
): Promise<FactoryFees | undefined> {
  try {
    const [, , beneficiaryFee, sweepTip] = await read();
    return { sweepTip: sweepTip.toString(), beneficiaryFee: beneficiaryFee.toString() };
  } catch (error) {
    if (!isRevert(error)) throw error;
    return undefined;
  }
}

// The row that the table holds for a token now: its Portal, or zero, and the fees of each of `factories` it lists.
export async function readLiveRow(
  client: PublicClient,
  table: Address,
  token: Address,
  factories: string[],
): Promise<LiveRow> {
  const portal = await readPortal(client, table, token);
  const listed: Record<string, FactoryFees> = {};
  if (portal !== zeroAddress)
    for (const factory of factories) {
      const fees = await readFees(() =>
        client.readContract({ address: table, abi: tableAbi, functionName: 'rowFor', args: [token, factory as Address] }),
      );
      if (fees) listed[factory.toLowerCase()] = fees;
    }
  return { portal, factories: listed };
}

function canonical(fees: Record<string, FactoryFees>): string {
  return JSON.stringify(
    Object.keys(fees)
      .map(key => key.toLowerCase())
      .sort()
      .map(key => [key, { sweepTip: fees[key]!.sweepTip, beneficiaryFee: fees[key]!.beneficiaryFee }]),
  );
}

export function sameRow(a: LiveRow, b: LiveRow): boolean {
  return a.portal.toLowerCase() === b.portal.toLowerCase() && canonical(a.factories) === canonical(b.factories);
}

// The live shape of a row that lists `factories`.
export function liveShape(portal: string, factories: ListedFactories): LiveRow {
  return {
    portal: portal.toLowerCase(),
    factories: Object.fromEntries(
      Object.entries(factories).map(([factory, { sweepTip, beneficiaryFee }]) => [factory, { sweepTip, beneficiaryFee }]),
    ),
  };
}

const emptyRow: LiveRow = { portal: zeroAddress, factories: {} };

export type RowWrite = { key: string; token: string; target: LiveRow; recorded: LiveRow | undefined };

// Adds each row or factory that the target has and the table does not. A row must still hold what the current receipt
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
    const factories = Object.keys(target.factories);
    const live = await readLiveRow(client, table, token as Address, factories);
    if (sameRow(live, target)) continue;
    const expected = recorded ?? emptyRow;
    requireValue(
      sameRow(live, {
        portal: expected.portal,
        factories: Object.fromEntries(Object.entries(expected.factories).filter(([factory]) => factories.includes(factory))),
      }),
      `row ${key} holds ${JSON.stringify(live)}, not the ${JSON.stringify(expected)} the current receipt recorded; ` +
        'it changed outside the deployer',
    );
    requireValue(
      live.portal === zeroAddress || live.portal === target.portal.toLowerCase(),
      `row ${key} routes to Portal ${live.portal}, not ${target.portal}; a new bridge needs a new forwarding table ID`,
    );
    const added = factories
      .filter(factory => !(factory in live.factories))
      .map(factory => ({
        sipaFactory: factory as Address,
        beneficiaryFee: BigInt(target.factories[factory]!.beneficiaryFee),
        sweepTip: BigInt(target.factories[factory]!.sweepTip),
      }));
    // A new token gets its row; a listed token gets only the factories it lacks.
    const listed = live.portal !== zeroAddress;
    let hash: Hex;
    if (listed) {
      const request = {
        address: table,
        abi: tableAbi,
        functionName: 'addFactories',
        args: [token as Address, added],
      } as const;
      await client.simulateContract({ ...request, account });
      hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    } else {
      const request = {
        address: table,
        abi: tableAbi,
        functionName: 'addRow',
        args: [token as Address, target.portal as Address, added],
      } as const;
      await client.simulateContract({ ...request, account });
      hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    }
    const receipt = await waitForReceipt(client, hash);
    requireValue(receipt.status === 'success', `${listed ? 'addFactories' : 'addRow'} for row ${key} failed: ${hash}`);
    requireValue(
      sameRow(await readLiveRow(client, table, token as Address, factories), target),
      `row ${key} did not update`,
    );
    txHashes[key] = hash;
    console.error(`Row ${key}: ${token} -> ${target.portal} (${hash})`);
  }
  return txHashes;
}

function parseSelectedRows(value: unknown): Record<string, { portal: string; factories: ListedFactories }> {
  return Object.fromEntries(
    Object.entries(record(value, 'selected rows')).map(([key, row]) => {
      const r = record(row, `selected row ${key}`);
      return [
        key,
        {
          portal: stringField(r.portal, `selected row ${key} Portal`, address).toLowerCase(),
          factories: parseListedFactories(r.factories, `selected row ${key} factories`),
        },
      ];
    }),
  );
}

// set_forwarding_rows OUTPUT_DIR BUCKET ENVIRONMENT FORWARDING_TABLE_ID: adds each row or SIPA factory that the table
// lacks, then approves the table on name-core's Resolver, so the Resolver predicts deposit addresses on it.
export async function setForwardingRows(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: set_forwarding_rows OUTPUT_DIR BUCKET ENVIRONMENT FORWARDING_TABLE_ID',
  );
  const selection = readJson(path.join(directory, 'forwarding-table-selection.json'), 'forwarding-table selection');
  const store = s3Store(bucket, environment);
  const current = readCurrent(store, forwardingTableUnit, id);
  const expected =
    selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'forwardingTable').ref;
  requireValue(sameRef(current?.ref, expected), 'forwarding-table current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('forwarding-table', `${environment}__${id}`, rpc);
  const table = contractAddress(release, 'forwardingTable') as Address;
  const selected = parseSelectedRows(selection.rows);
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
  const rows = Object.keys(selected)
    .sort()
    .map(key => {
      const bridge = readBridge(store, parseRevisionRef(bridges[key], environment, 'bridge').ref);
      const recordedRow = current?.record.rows[key];
      return {
        key,
        token: parseSeed(store.fetch(bridge.seed)).underlyingAddress.toLowerCase(),
        target: liveShape(selected[key]!.portal, selected[key]!.factories),
        recorded: recordedRow ? liveShape(recordedRow.portal, recordedRow.factories) : undefined,
      };
    });
  const txHashes = await writeRows(client, wallet, table, rows);
  const resolver = stringField(selection.resolver, 'approving Resolver', address) as Address;
  const approved = () => client.readContract({ address: resolver, abi: resolverAbi, functionName: 'approvedTable', args: [table] });
  let approveTxHash: string | undefined;
  if (!(await approved())) {
    const request = { address: resolver, abi: resolverAbi, functionName: 'approveTable', args: [table] } as const;
    await client.simulateContract({ ...request, account });
    const hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    const receipt = await waitForReceipt(client, hash);
    requireValue(receipt.status === 'success', `approveTable on ${resolver} failed: ${hash}`);
    requireValue(await approved(), `the Resolver ${resolver} does not approve the table`);
    approveTxHash = hash;
    console.error(`Approved ${table} on Resolver ${resolver} (${hash})`);
  }
  writeJson(path.join(directory, 'forwarding-table-rows.json'), {
    txHashes: { ...txHashes, ...(approveTxHash ? { approveTable: approveTxHash } : {}) },
  });
  console.log(JSON.stringify({ table, resolver, txHashes, approveTxHash: approveTxHash ?? null }, null, 2));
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
    parseRevisionRef(selection.nameCore, environment, 'nameCore').ref,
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
  const resolver = resolved.nameCore.contracts.resolver.toLowerCase();
  requireValue(resolver === stringField(selection.resolver, 'approving Resolver', address), 'the Resolver changed since preparation');
  const client = createPublicClient({ transport: http(rpc) });
  requireLive(liveCall(rpc, table, 'owner()(address)'), owner, 'forwarding-table owner');
  requireLive(liveCall(rpc, table, 'ROLLUP_VERSION()(uint256)').split(' ')[0], resolved.rollupVersion, 'table rollup version');
  requireLive(liveCall(rpc, table, '$beneficiary()(address)'), beneficiary, 'table beneficiary');
  requireLive(liveCall(rpc, resolver, 'approvedTable(address)(bool)', [table]), 'true', 'Resolver approval of the table');
  const selected = parseSelectedRows(selection.rows);
  const rows: Record<string, ForwardingRow> = {};
  for (const [key, { bridge, token }] of Object.entries(resolved.bridges)) {
    const target = selected[key]!;
    const live = await readLiveRow(client, table as Address, token as Address, Object.keys(target.factories));
    requireValue(sameRow(live, liveShape(target.portal, target.factories)), `row ${key} on chain differs from the run`);
    rows[key] = { bridge: bridge.id, token, portal: bridge.portal.toLowerCase(), factories: target.factories };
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
    resolver,
    seed,
    seedSha256,
    rows,
    calls: { setBeneficiary: beneficiary },
    rowTxHashes: existsSync(rowsOutput) ? record(readJson(rowsOutput, 'row transactions').txHashes, 'row transactions') : {},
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
