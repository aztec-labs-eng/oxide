import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Address, type Hex, createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { type BridgeReceipt, readBridge } from '../bridge/bridge_receipt.js';
import { type BridgeSeedDocument, deploymentSeedSha256, parseSeed, readSeedDocument } from '../bridge/parse_bridge_seed.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import { address, bytes32, cleanCommit, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { environmentChain, environmentName, requireSameL2 } from '../lib/environment.js';
import { type CatalogRef, fetchCatalogBytes, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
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
  readRequired,
  requireAnchor,
  requireCurrentRevision,
  requireDependency,
  s3Store,
  sameIdentity,
  sameRef,
  unitDirectory,
} from '../lib/unit_record.js';
import {
  type ForwardingTableReceipt,
  forwardingTableUnit,
  readForwardingTable,
} from '../forwarding_table/forwarding_table.js';
import { accountsUnit, readAccounts, type AccountsReceipt } from './accounts.js';
import {
  contractAddress,
  ethpvars,
  liveCall,
  liveCodeHash,
  nameOwner,
  readJson,
  releaseAddresses,
  replacedContracts,
  writeJson,
  zeroAddress,
} from './common.js';
import { bridgeRefsFile, bridgeRole, resolveRowBridges, rowKeys } from './row_bridges.js';
import {
  type SipaFactories,
  type SipaFactoryPins,
  type SipaType,
  computeSipaFactoryPins,
  pinnedFactories,
  predictNamePortal,
  sipaFactoryContracts,
  sipaImplementationContracts,
  sipaTypes,
} from './sipa_factories.js';
import {
  type SweepFees,
  type TableRow,
  feeTokenRow,
  listedFactories,
  liveShape,
  parseSweepFees,
  parseTableRows,
  readLiveRow,
  requireBeneficiaryFees,
  rowTypeFees,
  sameRow,
  sweepFeeRows,
  writeRows,
} from './table_rows.js';

type Json = Record<string, unknown>;
const decimal = /^(0|[1-9][0-9]*)$/;

// The name-core seed: the registration fee token and the registration terms, which the controller takes as
// constructor inputs, the sweep gas ceiling of each SIPA type, which name-core sets on every deposit subsidy, and the
// sweep fees of each SIPA type by row, which name-core writes on the forwarding table for its factories. The rows of
// the sweep fees are the rows of the app. `droppedRegistrationFactories` lists the registration factories that leave
// the controller's whitelist; drop one only after none of its SIPAs is pending.
export type NameCoreSeed = {
  feeTokenAddress: string;
  feeTokenCodeHash: string;
  registrationMin: string;
  registrationFee: string;
  sweepGasCeilings: SweepGasCeilings;
  sweepFees: SweepFees;
  droppedRegistrationFactories: string[];
};

// The sweep gas ceilings, by SIPA type.
export type SweepGasCeilings = Partial<Record<SipaType, string>>;

const seedFields = [
  'feeTokenAddress',
  'feeTokenCodeHash',
  'registrationMin',
  'registrationFee',
  'sweepGasCeilings',
  'sweepFees',
  'droppedRegistrationFactories',
];
const optionalSeedFields = ['droppedRegistrationFactories'];

function positive(value: unknown, name: string): string {
  const text = stringField(value, name, decimal);
  requireValue(BigInt(text) > 0n, `${name} must be positive`);
  return text;
}

// A ceiling of 0 stops the subsidy of a SIPA type. Deposits and registrations must keep a subsidy.
const subsidizedTypes: readonly SipaType[] = ['deposit', 'registration'];

// Every deposit subsidy lists each SIPA factory, so a checked-in seed sets the ceiling of each SIPA type. A revision
// recorded earlier may lack one.
function parseSweepGasCeilings(value: unknown, recorded: boolean): SweepGasCeilings {
  const ceilings = record(value, 'sweep gas ceilings');
  requireValue(Object.keys(ceilings).length > 0, 'sweep gas ceilings must list a SIPA type');
  for (const name of Object.keys(ceilings))
    requireValue((sipaTypes as string[]).includes(name), `sweep gas ceilings list an unknown SIPA type: ${name}`);
  if (!recorded)
    for (const type of sipaTypes) requireValue(type in ceilings, `sweep gas ceilings must list ${type}`);
  return Object.fromEntries(
    sipaTypes
      .filter(type => type in ceilings)
      .map(type => {
        const field = `${type} sweep gas ceiling`;
        return [
          type,
          subsidizedTypes.includes(type) ? positive(ceilings[type], field) : stringField(ceilings[type], field, decimal),
        ];
      }),
  );
}

function addressList(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  requireValue(Array.isArray(value), `${name} must be a list of addresses`);
  const list = value.map((item, index) => stringField(item, `${name}[${index}]`, address).toLowerCase());
  requireValue(new Set(list).size === list.length, `${name} lists an address twice`);
  requireValue(!list.includes(zeroAddress), `${name} lists the zero address`);
  return list;
}

// A revision recorded before the seed held the sweep gas ceilings or the sweep fees has none; a checked-in seed must
// hold them.
const recordedOptionalFields = ['sweepGasCeilings', 'sweepFees'];

export function parseNameCoreSeedDocument(value: unknown, { recorded = false } = {}): NameCoreSeed {
  const document = record(value, 'name-core seed');
  requireValue(
    Object.keys(document).length === 1 && 'deployment' in document,
    'name-core seed must contain only deployment',
  );
  const d = record(document.deployment, 'name-core seed deployment');
  const required = seedFields.filter(
    key => !optionalSeedFields.includes(key) && !(recorded && recordedOptionalFields.includes(key) && !(key in d)),
  );
  requireValue(
    Object.keys(d).every(key => seedFields.includes(key)) && required.every(key => key in d),
    'name-core seed deployment has missing or unexpected fields',
  );
  const seed: NameCoreSeed = {
    feeTokenAddress: stringField(d.feeTokenAddress, 'fee token', address).toLowerCase(),
    feeTokenCodeHash: stringField(d.feeTokenCodeHash, 'fee token code hash', bytes32).toLowerCase(),
    registrationMin: positive(d.registrationMin, 'registration minimum'),
    registrationFee: positive(d.registrationFee, 'registration fee'),
    sweepGasCeilings: 'sweepGasCeilings' in d ? parseSweepGasCeilings(d.sweepGasCeilings, recorded) : {},
    sweepFees: 'sweepFees' in d ? parseSweepFees(d.sweepFees) : {},
    droppedRegistrationFactories: addressList(d.droppedRegistrationFactories, 'dropped registration factories'),
  };
  // A registration deposits its minimum less the registration fee into the Portal, so that amount must be positive.
  requireValue(
    BigInt(seed.registrationMin) > BigInt(seed.registrationFee),
    'registration minimum does not deposit an amount into the Portal after fees',
  );
  return seed;
}

export function readNameCoreSeed(environment: string, id: string): { seed: NameCoreSeed; sha256: string } {
  stringField(environment, 'environment', environmentName);
  parseUnitId('nameCore', id);
  const seeds = path.join(root, 'environments/deployments/seeds', environment);
  const file = path.join(seeds, 'name-cores', `${seedName(environment, id)}.json`);
  requireValue(existsSync(file), `missing checked-in name-core seed: ${file}`);
  const bytes = readFileSync(file);
  return { seed: parseNameCoreSeedDocument(parseJson(bytes, 'name-core seed')), sha256: sha256(bytes) };
}

export function resolverPins(): { circuitSha256: string; vkSha256: string; verifierSha256: string } {
  const digest = (file: string) => sha256(readFileSync(path.join(root, file)));
  return {
    circuitSha256: digest('noir-projects/resolver_circuit/pinned/resolver_circuit.json'),
    vkSha256: digest('noir-projects/resolver_circuit/pinned/vk'),
    verifierSha256: digest('l1-contracts/src/pinned/PinnedResolverVerifier.sol'),
  };
}

export type NameCoreContracts = {
  // The SIPA factory of each type, and the implementation that each created.
  depositSIPAFactory?: string;
  registrationSIPAFactory?: string;
  addPasskeySIPAFactory?: string;
  depositSIPA?: string;
  registrationSIPA?: string;
  addPasskeySIPA?: string;
  namePortal: string;
  registrationController: string;
  entryPoint: string;
  resolver: string;
  resolverVerifier: string;
  resolverTranscript: string;
};

// The SIPA contracts. A new one replaces the one before it, which stays on chain, so its SIPAs still sweep.
const sipaContracts = [
  ...sipaTypes.map(type => sipaFactoryContracts[type]),
  ...sipaTypes.map(type => sipaImplementationContracts[type]),
] as const;

export type NameCoreBody = Json & {
  owner: string;
  initialBeneficiary: string;
  // The deposit subsidy of each row whose bridge enables subsidies. Each pays only the sweeps that the channel's
  // OperationExecutor relays.
  depositSubsidies: Record<string, string>;
  // The registration factories that the controller allows: its whitelist. A revision that the earlier name-core code
  // recorded has none.
  registrationFactories?: string[];
  // The row of each token that name-core wrote on its forwarding table, with name-core's SIPA factories. A revision
  // that the earlier name-core code recorded has none.
  tableRows?: Record<string, TableRow>;
  contracts: NameCoreContracts;
  calls: Json;
};

export type NameCoreReceipt = UnitRecord<NameCoreBody>;

// The contracts a revision records. A run reads only the SIPA contracts of its previous revision, so they are optional.
function parseContracts(value: unknown): NameCoreContracts {
  const c = record(value, 'name-core contracts');
  const at = (name: keyof NameCoreContracts) => stringField(c[name], `name-core ${name}`, address).toLowerCase();
  return {
    ...Object.fromEntries(sipaContracts.filter(name => c[name] !== undefined).map(name => [name, at(name)])),
    namePortal: at('namePortal'),
    registrationController: at('registrationController'),
    entryPoint: at('entryPoint'),
    resolver: at('resolver'),
    resolverVerifier: at('resolverVerifier'),
    resolverTranscript: at('resolverTranscript'),
  };
}

function optionalList(value: unknown, name: string): string[] | undefined {
  return value === undefined ? undefined : addressList(value, name);
}

// The replaceable name contracts and the SIPA factories. They are bound to their accounts: every contract here points
// at that NameRegistry. Name-core holds the deposit subsidy of each row, so it binds the bridge of each row, and the
// subsidies take the channel's OperationExecutor as a constructor input, so it binds a channel on the bridges' L2: a
// new channel is a new set of subsidies. Each SIPA factory pins the forwarding table, so name-core follows the table,
// and writes a row on it for each token, with the fees of its own factories. The table address is fixed for the
// table's ID, so any revision of that table serves. A move to another table is a new set of factories. The
// controller's initial beneficiary is a constructor input, so it is fixed for the ID.
export const nameCoreUnit: UnitSpec<NameCoreBody> = {
  kind: 'nameCore',
  stages: ['deployed'],
  anchoredBy: ['accounts'],
  fixed: body => ({ initialBeneficiary: body.initialBeneficiary }),
  facts: ({ sourceCommit: _commit, plans: _plans, observed: _observed, rowTxHashes: _txs, ...facts }) => facts,
  parseBody: (r, { requires }) => {
    requireDependency(requires, 'accounts', 'accounts', 'identity');
    for (const key of rowKeys(requires)) requireDependency(requires, bridgeRole(key), 'bridge', 'identity');
    if (requires.channel) requireDependency(requires, 'channel', 'channel', 'identity');
    // A revision that the earlier name-core code recorded links its table with an exact pin.
    requireValue(
      requires.forwardingTable === undefined || requires.forwardingTable.kind === 'forwardingTable',
      'requires.forwardingTable must be a dependency on a forwarding table',
    );
    const subsidies = record(r.depositSubsidies ?? {}, 'deposit subsidies');
    return {
      ...r,
      owner: stringField(r.owner, 'name-core owner', address),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address),
      depositSubsidies: Object.fromEntries(
        Object.entries(subsidies).map(([key, at]) => [key, stringField(at, `row ${key} deposit subsidy`, address).toLowerCase()]),
      ),
      registrationFactories: optionalList(r.registrationFactories, 'registration factories'),
      tableRows: r.tableRows === undefined ? undefined : parseTableRows(r.tableRows, 'forwarding-table rows'),
      contracts: parseContracts(r.contracts),
      calls: record(r.calls, 'recorded calls'),
    };
  },
};

export function readNameCore(store: Store, ref: unknown): NameCoreReceipt {
  return readRecord(store, nameCoreUnit, ref);
}

// The SIPA factory of each type that a name-core revision deployed. It must record each factory and implementation.
export function nameCoreSipaFactories(nameCore: NameCoreReceipt): SipaFactories {
  const c = nameCore.contracts;
  requireValue(
    sipaContracts.every(name => c[name] !== undefined),
    `name-core ${nameCore.id} records no SIPA factory and implementation of each type; deploy a new name-core revision`,
  );
  return Object.fromEntries(sipaTypes.map(type => [type, c[sipaFactoryContracts[type]]!])) as SipaFactories;
}

// The rows that a name-core revision wrote on its forwarding table. It must record them.
export function nameCoreTableRows(nameCore: NameCoreReceipt): Record<string, TableRow> {
  requireValue(
    nameCore.tableRows !== undefined && nameCore.requires.forwardingTable !== undefined,
    `name-core ${nameCore.id} records no forwarding-table rows; deploy a new name-core revision`,
  );
  return nameCore.tableRows;
}

// The bridge of each row of a name-core revision. The bridge must still have the identity it recorded.
export function nameCoreBridges(store: Store, nameCore: NameCoreReceipt): Record<string, BridgeReceipt> {
  return Object.fromEntries(
    rowKeys(nameCore.requires).map(key => {
      const upstream = nameCore.requires[bridgeRole(key)]!;
      const bridge = readBridge(store, upstream.ref);
      requireValue(sameIdentity(bridge, upstream), `requires.${bridgeRole(key)} recorded another identity than ${bridge.id} has`);
      return [key, bridge];
    }),
  );
}

function cast(rpc: string, at: string, signature: string, args: string[] = []): string {
  return liveCall(rpc, at, signature, args);
}

function requireEqual(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs from pinned inputs`);
}

// The chain facts name-core relies on, read live: the accounts' L1, the fee token and the Aztec Registry.
function preflight(accounts: AccountsReceipt, seed: NameCoreSeed, environment: string): Json {
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const chain = environmentChain(environment);
  requireEqual(run('cast', ['chain-id', '--rpc-url', rpc]).stdout.trim(), accounts.l1ChainId, 'L1 chain ID');
  requireEqual(
    run('cast', ['block', '0', '--field', 'hash', '--rpc-url', rpc]).stdout.trim(),
    accounts.l1GenesisHash,
    'L1 genesis',
  );
  requireEqual(liveCodeHash(seed.feeTokenAddress, rpc), seed.feeTokenCodeHash, 'fee token code hash');
  requireEqual(liveCodeHash(chain.registryAddress, rpc), chain.registryCodeHash, 'Aztec Registry code hash');
  return { chainId: accounts.l1ChainId, genesisHash: accounts.l1GenesisHash };
}

type RowBridge = { bridge: string; portal: string; portalCodeHash: string; token: string; document: BridgeSeedDocument };

type Resolved = {
  accounts: AccountsReceipt;
  accountsRef: CatalogRef;
  table: ForwardingTableReceipt;
  tableRef: CatalogRef;
  channel: ChannelReceipt;
  channelRef: CatalogRef;
  rows: Record<string, RowBridge>;
  rollupVersion: string;
  feeKey: string;
  feeTokenFunder: string;
  requires: Requires;
};

// The seed's rows are the bridges of the run. Registrations settle in the fee token, so its row lists registration
// fees, and the registration fee pays their sweep tip. Only the table's beneficiary row charges a beneficiary fee.
export function requireSeedRows(seed: NameCoreSeed, rows: Record<string, { token: string }>, beneficiaryRow: string): void {
  const keys = Object.keys(rows).sort();
  requireValue(
    JSON.stringify(sweepFeeRows(seed.sweepFees)) === JSON.stringify(keys),
    `the name-core seed rows (${sweepFeeRows(seed.sweepFees).join(', ')}) differ from the bridges of the run (${keys.join(', ')})`,
  );
  const feeKey = feeTokenRow(rows, seed.feeTokenAddress);
  const registration = seed.sweepFees.registration?.[feeKey];
  requireValue(registration, `row ${feeKey} has the fee token, so the seed must list its registration fees`);
  requireValue(
    BigInt(seed.registrationFee) >= BigInt(registration.sweepTip),
    `registration fee is below the registration sweep tip of row ${feeKey}`,
  );
  requireBeneficiaryFees(seed.sweepFees, beneficiaryRow);
}

// The rows that a run writes on the table: the bridge, token and Portal of each row, and name-core's factory of each
// SIPA type that the seed lists for the row, with the seed's fees.
export function targetTableRows(
  rows: Record<string, { bridge: string; token: string; portal: string }>,
  sweepFees: SweepFees,
  sipaFactories: SipaFactories,
): Record<string, TableRow> {
  return Object.fromEntries(
    Object.keys(rows)
      .sort()
      .map(key => {
        const { bridge, token, portal } = rows[key]!;
        return [key, { bridge, token, portal, factories: listedFactories(rowTypeFees(sweepFees, key), sipaFactories) }];
      }),
  );
}

// The accounts, the forwarding table, the bridge of each row and the channel a name-core run serves, with the bridge
// seed of each row. One bridge must hold the fee token and take a registration's minimum. The table must be on the
// bridges' L2 and route the beneficiary fees to the FPC funder of a row's bridge. The channel must be on the bridges'
// L2, because the deposit subsidies pay only its executor's relays.
export function resolveNameCore(
  store: Store,
  environment: string,
  accountsRef: CatalogRef,
  tableRef: CatalogRef,
  bridgeRefs: Record<string, CatalogRef>,
  channelRef: CatalogRef,
  seed: NameCoreSeed,
): Resolved {
  const accounts = readAccounts(store, accountsRef);
  const table = readForwardingTable(store, tableRef);
  requireCurrentRevision(store, forwardingTableUnit, table.id, tableRef, `forwarding table ${table.id} reference is not its current revision`);
  const channel = readRecord(store, channelUnit, channelRef) as ChannelReceipt;
  const resolved = resolveRowBridges(store, bridgeRefs);
  requireValue(
    accounts.l1ChainId === resolved.l1ChainId &&
      String(accounts.l1GenesisHash).toLowerCase() === resolved.l1GenesisHash.toLowerCase(),
    'the bridges are on another L1 chain than the accounts',
  );
  const rows: Record<string, RowBridge> = {};
  for (const [key, { bridge, token }] of Object.entries(resolved.bridges)) {
    requireSameL2(channel, bridge, 'channel is on another L2 than the bridges');
    const factory = parseSeed(store.fetch(bridge.seed)).bridgeFactory;
    const document = readSeedDocument(environment, bridge.id, factory);
    requireValue(
      deploymentSeedSha256(document) === bridge.seed.sha256,
      `checked-in seed of ${bridge.id} differs from its bridge receipt`,
    );
    rows[key] = {
      bridge: bridge.id,
      portal: bridge.portal.toLowerCase(),
      portalCodeHash: bridge.portalDeployment.codeHash,
      token,
      document,
    };
  }
  requireValue(table.rollupVersion === resolved.rollupVersion, 'the forwarding table is on another L2 than the bridges');
  const beneficiaryBridge = resolved.bridges[table.beneficiaryRow];
  requireValue(
    beneficiaryBridge && sameIdentity(table.requires[bridgeRole(table.beneficiaryRow)], beneficiaryBridge.bridge),
    `the forwarding table ${table.id} takes its beneficiary from another bridge than row ${table.beneficiaryRow} of the run`,
  );
  requireSeedRows(seed, rows, table.beneficiaryRow);
  const feeKey = feeTokenRow(rows, seed.feeTokenAddress);
  // A registration deposits its minimum less the registration fee into the fee token's Portal.
  const feeBridge = resolved.bridges[feeKey]!.bridge;
  requireValue(
    BigInt(seed.registrationMin) <= BigInt(feeBridge.txAmountCap),
    `registration minimum exceeds the transaction amount cap of ${feeBridge.id}`,
  );
  requireValue(
    BigInt(seed.registrationMin) < BigInt(parseSeed(store.fetch(feeBridge.seed)).globalLimit),
    `registration minimum exceeds the global limit of ${feeBridge.id}`,
  );
  return {
    accounts,
    accountsRef,
    table,
    tableRef,
    channel,
    channelRef,
    rows,
    rollupVersion: resolved.rollupVersion,
    feeKey,
    feeTokenFunder: feeBridge.fpcFunder.toLowerCase(),
    requires: {
      accounts: dependency('identity', accountsRef, accounts),
      forwardingTable: dependency('identity', tableRef, table),
      ...resolved.requires,
      channel: dependency('identity', channelRef, channel),
    },
  };
}

function hclString(value: string): string {
  return JSON.stringify(value);
}

// The ceiling calls of one row's deposit subsidy, one for each SIPA factory. The subsidy accepts the SIPAs of a
// factory only when it lists it, so a ceiling of 0 lists the factory with no subsidy.
function sweepGasCeilingResources(key: string, ceilings: SweepGasCeilings): string[] {
  return sipaTypes
    .filter(type => ceilings[type] !== undefined)
    .flatMap(type => {
      const gas = hclString(ceilings[type]!);
      const call = `setSweepGasCeiling_${key}_${type}`;
      const factory = `contracts.${sipaFactoryContracts[type]}`;
      return [
        '',
        `variable "previousSweepGasCeiling_${key}_${type}" {`,
        '  default = [false, "0"]',
        '}',
        '',
        `resource "call" "${call}" {`,
        `  target = contracts.depositSubsidy_${key}`,
        '  method = "setSweepGasCeiling"',
        `  args = [${factory}.address, ${gas}]`,
        '  owner_only = true',
        `  after = [contracts.depositSubsidy_${key}, ${factory}]`,
        '}',
        '',
        `resource "check" "${call}Result" {`,
        `  target = calls.${call}`,
        '  getter = "$sweepGasCeilings"',
        `  args = [${factory}.address]`,
        `  before = var.previousSweepGasCeiling_${key}_${type}`,
        `  equals = [true, ${gas}]`,
        '}',
      ];
    });
}

// The deposit subsidy of one row, its Portal and price feed, and the subsidy's config and sweep gas ceilings. The
// deployer writes them, because Etherplan has no loops.
export function rowResources(key: string, row: {
  portal: string;
  portalCodeHash: string;
  token: string;
  priceFeed: string;
  priceFeedCodeHash: string;
  config: string[];
  sweepGasCeilings: SweepGasCeilings;
}): string {
  const config = `[${row.config.map(hclString).join(', ')}]`;
  return `${[
    `# Row ${key}. prepare_name_core writes this file.`,
    '',
    `resource "external" "portal_${key}" {`,
    `  address = ${hclString(row.portal)}`,
    `  code_hash = ${hclString(row.portalCodeHash)}`,
    '  abi = [',
    '    { type = "function", name = "UNDERLYING", stateMutability = "view", inputs = [], outputs = [{ name = "", type = "address" }] },',
    '    { type = "function", name = "ROLLUP_VERSION", stateMutability = "view", inputs = [], outputs = [{ name = "", type = "uint256" }] },',
    '  ]',
    '}',
    '',
    `resource "check" "portal_${key}State" {`,
    `  target = externals.portal_${key}`,
    `  UNDERLYING = ${hclString(row.token)}`,
    '  ROLLUP_VERSION = var.rollupVersion',
    '}',
    '',
    `resource "external" "priceFeed_${key}" {`,
    `  address = ${hclString(row.priceFeed)}`,
    `  code_hash = ${hclString(row.priceFeedCodeHash)}`,
    '}',
    '',
    `resource "contract" "depositSubsidy_${key}" {`,
    '  artifact = "../../dist/l1_stealth_deposit/artifacts/DepositSubsidy.sol/DepositSubsidy.json"',
    '  source = "src/periphery/DepositSubsidy.sol"',
    '  name = "DepositSubsidy"',
    '  salt = derive',
    '  args = [',
    '    var.owner,',
    `    externals.portal_${key}.address,`,
    '    externals.operationExecutor.address,',
    `    externals.priceFeed_${key}.address,`,
    '    [],',
    '  ]',
    `  after = [externals.portal_${key}, externals.operationExecutor, externals.priceFeed_${key}]`,
    '}',
    '',
    `resource "check" "depositSubsidy_${key}State" {`,
    `  target = contracts.depositSubsidy_${key}`,
    '  owner = var.owner',
    `  PORTAL = externals.portal_${key}.address`,
    `  TOKEN = ${hclString(row.token)}`,
    '  EXECUTOR = externals.operationExecutor.address',
    `  PRICE_FEED = externals.priceFeed_${key}.address`,
    '}',
    '',
    `variable "previousDepositConfig_${key}" {`,
    '  type = list(string)',
    '  default = ["0", "0", "0"]',
    '}',
    '',
    `resource "call" "setDepositConfig_${key}" {`,
    `  target = contracts.depositSubsidy_${key}`,
    '  method = "setDepositConfig"',
    `  args = ${config}`,
    '  owner_only = true',
    `  after = [contracts.depositSubsidy_${key}]`,
    '}',
    '',
    `resource "check" "setDepositConfig_${key}Result" {`,
    `  target = calls.setDepositConfig_${key}`,
    '  getter = "$depositConfig"',
    `  before = var.previousDepositConfig_${key}`,
    `  equals = ${config}`,
    '}',
    ...sweepGasCeilingResources(key, row.sweepGasCeilings),
  ].join('\n')}\n`;
}

// The channel's OperationExecutor, which every row's deposit subsidy takes as a constructor input. The deployer writes
// it to the rows file, so a run with no subsidy needs no executor.
export function executorResource(executor: { address: string; codeHash: string }): string {
  return `${[
    "# The channel's OperationExecutor. Each deposit subsidy pays only the sweeps that it relays.",
    '',
    'resource "external" "operationExecutor" {',
    `  address = ${hclString(executor.address)}`,
    `  code_hash = ${hclString(executor.codeHash)}`,
    '}',
  ].join('\n')}\n`;
}

export const rowsFile = path.join(root, 'etherplan/name-core/rows.ethp');
export const registrationFile = path.join(root, 'etherplan/name-core/registration.ethp');

function depositConfig(document: BridgeSeedDocument): string[] {
  const d = document.policies.deposits;
  return [d.targetRelayerProfit, d.maxSubsidyPerOperation, d.minCreditedAmount];
}

// The rows file of a run: the channel's executor and one block for each row whose bridge enables subsidies.
function rowsEthp(
  rows: Record<string, RowBridge>,
  executor: { address: string; codeHash: string },
  sweepGasCeilings: SweepGasCeilings,
): string {
  const keys = Object.keys(rows).sort().filter(key => rows[key]!.document.deployment.withdrawalSubsidyEnabled);
  if (keys.length === 0) return '';
  const blocks = keys.map(key => {
    const { portal, portalCodeHash, token, document } = rows[key]!;
    return rowResources(key, {
      portal,
      portalCodeHash,
      token,
      priceFeed: document.deployment.withdrawalPriceFeedAddress,
      priceFeedCodeHash: document.deployment.withdrawalPriceFeedCodeHash,
      config: depositConfig(document),
      sweepGasCeilings,
    });
  });
  return [executorResource(executor), ...blocks].join('\n');
}

export type RegistrationFactoriesPlan = {
  // The registration factories that the controller allows after the run. The owner allows each of them.
  whitelist: string[];
  // The factories that the owner removes from the whitelist.
  dropped: string[];
};

// A registration SIPA calls the controller that the NameRegistry points at when it sweeps, and the controller accepts
// the SIPAs of the factories on its whitelist. The whitelist is the previous one, plus the current registration
// factory, minus the seed's dropped factories, so a new factory does not strand a pending registration of an earlier
// one. The controller does not take a factory, so a new registration factory keeps the controller.
export function planRegistrationFactories(args: {
  previous: string[] | undefined;
  registrationFactory: string;
  droppedFactories: string[];
}): RegistrationFactoriesPlan {
  const registrationFactory = args.registrationFactory.toLowerCase();
  const dropped = [...new Set(args.droppedFactories.map(factory => factory.toLowerCase()))].sort();
  requireValue(
    !dropped.includes(registrationFactory),
    `the seed drops the current registration factory ${registrationFactory} from the whitelist`,
  );
  const whitelist = [...new Set([...(args.previous ?? []), registrationFactory].map(factory => factory.toLowerCase()))]
    .filter(factory => !dropped.includes(factory))
    .sort();
  return { whitelist, dropped };
}

function whitelistCall(factory: string, allow: boolean): { id: string; lines: string[] } {
  const id = `${allow ? 'allow' : 'drop'}RegistrationFactory_${factory.slice(2)}`;
  return {
    id,
    lines: [
      '',
      `resource "call" "${id}" {`,
      '  target = contracts.registrationController',
      '  method = "setRegistrationFactory"',
      `  args = [${hclString(factory)}, ${allow}]`,
      '  owner_only = true',
      '  after = [contracts.registrationController]',
      '}',
      '',
      `resource "check" "${id}Result" {`,
      `  target = calls.${id}`,
      '  getter = "isRegistrationFactory"',
      `  args = [${hclString(factory)}]`,
      `  before = ${!allow}`,
      `  equals = ${allow}`,
      '}',
    ],
  };
}

// The owner calls that set the controller's whitelist, then the NameRegistry repoint, which waits for them: a pending
// SIPA of an earlier factory never meets a controller that rejects it. A call whose result already holds does nothing.
export function registrationResources(plan: RegistrationFactoriesPlan): string {
  const calls = [
    ...plan.whitelist.map(factory => whitelistCall(factory, true)),
    ...plan.dropped.map(factory => whitelistCall(factory, false)),
  ];
  return `${[
    "# The registration controller's whitelist, then the NameRegistry repoint. prepare_name_core writes this file.",
    ...calls.flatMap(call => call.lines),
    '',
    'resource "call" "setRegistrationController" {',
    '  target = contracts.nameRegistry',
    '  method = "updateRegistrationController"',
    '  args = [contracts.registrationController.address]',
    '  owner_only = true',
    `  after = [${['contracts.registrationController', 'calls.addFeeTokenBeneficiary', ...calls.map(call => `calls.${call.id}`)].join(', ')}]`,
    '}',
    '',
    'resource "check" "setRegistrationControllerResult" {',
    '  target = calls.setRegistrationController',
    '  getter = "registrationController"',
    '  before = var.previousRegistrationController',
    '  equals = contracts.registrationController.address',
    '}',
  ].join('\n')}\n`;
}

// What a first revision of a name-core ID takes over: the registry values it repoints from, and the whitelist of the
// name-core it replaces, so that the pending registrations of that name-core still settle.
export type Handover = { calls: Json; registrationFactories?: string[] };

// A new name-core ID on existing accounts takes over the NameRegistry from the name-core it points at now. That
// name-core must be on the same accounts and its receipt must record those contracts, or adopted accounts must name
// them as the earlier pipeline's; any other value changed outside the deployer.
export function readHandover(store: Store, accounts: AccountsReceipt, rpc: string): Handover {
  const registry = accounts.contracts.nameRegistry;
  return handoverFrom(
    store,
    accounts,
    cast(rpc, registry, 'registrationController()(address)').toLowerCase(),
    cast(rpc, registry, 'resolver()(address)').toLowerCase(),
  );
}

// The handover from the controller and resolver the NameRegistry points at now.
export function handoverFrom(store: Store, accounts: AccountsReceipt, controller: string, resolver: string): Handover {
  const zero = `0x${'0'.repeat(40)}`;
  if (controller === zero && resolver === zero) return { calls: {} };
  const calls = { setRegistrationController: controller, setResolver: resolver };
  const legacy = accounts.adopted?.legacyNameCore;
  if (legacy?.registrationController === controller && legacy.resolver === resolver) {
    console.error(`Taking over the NameRegistry from the earlier pipeline that ${accounts.id} adopted`);
    return { calls };
  }
  const ids = [
    ...new Set(
      store
        .list('deployments/name-core/')
        .map(key => /^deployments\/name-core\/([^/]+)\/current\.json$/.exec(key)?.[1])
        .filter((id): id is string => id !== undefined),
    ),
  ];
  const owner = ids
    .map(id => readCurrent(store, nameCoreUnit, id)?.record)
    .find(
      record =>
        record !== undefined &&
        sameIdentity(record.requires.accounts, accounts) &&
        record.contracts.registrationController.toLowerCase() === controller &&
        record.contracts.resolver.toLowerCase() === resolver,
    );
  requireValue(
    owner,
    `the NameRegistry points at controller ${controller} and resolver ${resolver}, which no name-core of ` +
      `${accounts.id} recorded; it changed outside the deployer`,
  );
  console.error(`Taking over the NameRegistry from ${owner.id}`);
  return { calls, registrationFactories: owner.registrationFactories };
}

// prepare_name_core ACCOUNTS_REF FORWARDING_TABLE_REF BRIDGE_REFS_JSON CHANNEL_REF BUCKET ENVIRONMENT NAME_CORE_ID
// OUTPUT_DIR
// BRIDGE_REFS_JSON maps each row key to the bridge reference of that row.
export async function prepareNameCore(args: string[]): Promise<void> {
  const [accountsFile, tableFile, bridgesFile, channelFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    accountsFile && tableFile && bridgesFile && channelFile && bucket && environment && id && directory &&
      extra.length === 0,
    'usage: prepare_name_core ACCOUNTS_REF FORWARDING_TABLE_REF BRIDGE_REFS_JSON CHANNEL_REF BUCKET ENVIRONMENT ' +
      'NAME_CORE_ID OUTPUT_DIR',
  );
  parseUnitId('nameCore', id);
  const store = s3Store(bucket, environment);
  const seed = readNameCoreSeed(environment, id);
  const resolved = resolveNameCore(
    store,
    environment,
    parseRevisionRef(parseJson(readFileSync(accountsFile), accountsFile), environment, 'accounts').ref,
    parseRevisionRef(parseJson(readFileSync(tableFile), tableFile), environment, 'forwardingTable').ref,
    bridgeRefsFile(bridgesFile, environment),
    parseRevisionRef(parseJson(readFileSync(channelFile), channelFile), environment, 'channel').ref,
    seed.seed,
  );
  const { accounts, table } = resolved;
  const owner = nameOwner(environment);
  requireValue(owner.toLowerCase() === accounts.owner.toLowerCase(), 'NAME_OWNER is not the accounts owner');
  // The owner key writes the rows of name-core's factories on the table.
  requireValue(owner.toLowerCase() === table.owner.toLowerCase(), 'NAME_OWNER is not the forwarding-table owner');
  const current = readCurrent(store, nameCoreUnit, id);
  // The owner is the first registration beneficiary; the fee token's FPC funder is added for the bridges.
  const initialBeneficiary = current?.record.initialBeneficiary ?? owner;
  requireAnchor(nameCoreUnit, current, { initialBeneficiary } as NameCoreBody, resolved.requires);
  const observed = preflight(accounts, seed.seed, environment);
  const chain = environmentChain(environment);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  // Registration fees are paid in the fee token; a funder that converts another token would strand them.
  requireEqual(
    cast(rpc, resolved.feeTokenFunder, 'inputToken()(address)'),
    seed.seed.feeTokenAddress,
    'fee token FPC funder input',
  );
  const mixer = etherplanMixer(environment, 'nameCore', id);
  const namePortal = predictNamePortal(
    mixer,
    accounts.contracts.nameRegistry,
    chain.registryAddress,
    accounts.contracts.accountFactory,
  );
  const pins = await computeSipaFactoryPins(Number(accounts.l1ChainId), mixer, {
    nameRegistry: accounts.contracts.nameRegistry,
    accountFactory: accounts.contracts.accountFactory,
    namePortal,
    forwardingTable: table.table,
  });
  const tableRows = targetTableRows(resolved.rows, seed.seed.sweepFees, pinnedFactories(pins));
  // A revision starts from its ID's last record; a new ID starts from the name-core it takes over from.
  const earlier: Handover = current === undefined ? readHandover(store, accounts, rpc) : current.record;
  const registration = planRegistrationFactories({
    previous: earlier.registrationFactories,
    registrationFactory: pins.registration.factory,
    droppedFactories: seed.seed.droppedRegistrationFactories,
  });
  writeFileSync(
    path.join(directory, 'name-core.ethpvars'),
    ethpvars({
      chainId: accounts.l1ChainId,
      owner,
      nameRegistryAddress: accounts.contracts.nameRegistry,
      nameRegistryCodeHash: liveCodeHash(accounts.contracts.nameRegistry, rpc),
      accountFactoryAddress: accounts.contracts.accountFactory,
      accountFactoryCodeHash: liveCodeHash(accounts.contracts.accountFactory, rpc),
      forwardingTableAddress: table.table,
      forwardingTableCodeHash: liveCodeHash(table.table, rpc),
      feeTokenAddress: seed.seed.feeTokenAddress,
      feeTokenCodeHash: seed.seed.feeTokenCodeHash,
      aztecRegistryAddress: chain.registryAddress,
      aztecRegistryCodeHash: chain.registryCodeHash,
      depositSIPAFactoryCodeHash: pins.deposit.factoryCodeHash,
      depositSIPACodeHash: pins.deposit.implementationCodeHash,
      registrationSIPAFactoryCodeHash: pins.registration.factoryCodeHash,
      registrationSIPACodeHash: pins.registration.implementationCodeHash,
      addPasskeySIPAFactoryCodeHash: pins.add_passkey.factoryCodeHash,
      addPasskeySIPACodeHash: pins.add_passkey.implementationCodeHash,
      registrationMin: seed.seed.registrationMin,
      registrationFee: seed.seed.registrationFee,
      initialBeneficiary,
      rollupVersion: resolved.rollupVersion,
      feeTokenFunder: resolved.feeTokenFunder,
    }),
    { mode: 0o600 },
  );
  writeFileSync(rowsFile, rowsEthp(resolved.rows, resolved.channel.executor, seed.seed.sweepGasCeilings));
  writeFileSync(registrationFile, registrationResources(registration));
  // The values the repoint calls left at the last publish; a repoint must start from them.
  writeJson(path.join(directory, 'name-core-calls.json'), earlier.calls);
  writeJson(path.join(directory, 'name-core-selection.json'), {
    accounts: resolved.accountsRef,
    forwardingTable: resolved.tableRef,
    bridges: Object.fromEntries(rowKeys(resolved.requires).map(key => [key, resolved.requires[bridgeRole(key)]!.ref])),
    channel: resolved.channelRef,
    requires: resolved.requires,
    owner,
    initialBeneficiary,
    feeTokenFunder: resolved.feeTokenFunder,
    seed: seed.seed,
    seedSha256: seed.sha256,
    rowsSha256: sha256(readFileSync(rowsFile)),
    registrationSha256: sha256(readFileSync(registrationFile)),
    resolverPin: resolverPins(),
    sipaFactoryPins: pins,
    namePortal,
    registrationFactories: registration,
    tableRows,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
    observed,
  });
  console.log(
    JSON.stringify(
      {
        workspace: `${environment}__${id}`,
        accounts: resolved.accountsRef,
        forwardingTable: table.table,
        channel: resolved.channelRef,
        sipaFactories: pinnedFactories(pins),
        registrationFactories: registration.whitelist,
      },
      null,
      2,
    ),
  );
}

function parseRegistrationPlan(value: unknown): RegistrationFactoriesPlan {
  const plan = record(value, 'registration factories');
  return {
    whitelist: addressList(plan.whitelist, 'registration factories'),
    dropped: addressList(plan.dropped, 'dropped registration factories'),
  };
}

// The factory of each SIPA type that the apply deployed, which must be where the pins put it.
function deployedFactories(release: ReturnType<typeof releaseAddresses>, pins: SipaFactoryPins): SipaFactories {
  return Object.fromEntries(
    sipaTypes.map(type => {
      const factory = contractAddress(release, sipaFactoryContracts[type]).toLowerCase();
      requireValue(factory === pins[type].factory.toLowerCase(), `the ${type} SIPA factory is not where the pins put it`);
      return [type, factory];
    }),
  ) as SipaFactories;
}

// set_name_core_rows OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID: after apply, adds each row or SIPA factory of
// name-core that the forwarding table lacks. The owner key of the table signs.
export async function setNameCoreRows(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: set_name_core_rows OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID',
  );
  const selection = readJson(path.join(directory, 'name-core-selection.json'), 'name-core selection');
  const store = s3Store(bucket, environment);
  const current = readCurrent(store, nameCoreUnit, id);
  const expected = selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'nameCore').ref;
  requireValue(sameRef(current?.ref, expected), 'name-core current receipt changed since preparation');
  const table = readForwardingTable(store, parseRevisionRef(selection.forwardingTable, environment, 'forwardingTable').ref);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('name-core', `${environment}__${id}`, rpc);
  const factories = deployedFactories(release, record(selection.sipaFactoryPins, 'SIPA factory pins') as unknown as SipaFactoryPins);
  for (const type of sipaTypes)
    requireEqual(cast(rpc, factories[type], 'FORWARDING_TABLE()(address)'), table.table, `${type} SIPA factory table`);
  const rows = parseTableRows(selection.tableRows, 'selected forwarding-table rows');
  const account = privateKeyToAccount(stringField(process.env.OWNER_PRIVATE_KEY, 'OWNER_PRIVATE_KEY', bytes32) as Hex);
  requireValue(account.address.toLowerCase() === table.owner.toLowerCase(), 'OWNER_PRIVATE_KEY is not the forwarding-table owner');
  const client = createPublicClient({ transport: http(rpc) });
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
  const txHashes = await writeRows(
    client,
    wallet,
    table.table as Address,
    Object.entries(rows).map(([key, row]) => ({ key, token: row.token, target: liveShape(row.portal, row.factories) })),
  );
  writeJson(path.join(directory, 'name-core-rows.json'), { txHashes });
  console.log(JSON.stringify({ table: table.table, txHashes }, null, 2));
}

const depositSubsidyAbi = parseAbi([
  'function $depositConfig() view returns (uint256, uint256, uint256)',
  'function $sweepGasCeilings(address sipaFactory) view returns (bool listed, uint248 gas)',
]);

// publish_name_core OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID
export async function publishNameCore(args: string[]): Promise<void> {
  const [directory, bucket, environment, id, ...extra] = args;
  requireValue(
    directory && bucket && environment && id && extra.length === 0,
    'usage: publish_name_core OUTPUT_DIR BUCKET ENVIRONMENT NAME_CORE_ID',
  );
  const selection = readJson(path.join(directory, 'name-core-selection.json'), 'name-core selection');
  const sourceCommit = stringField(selection.sourceCommit, 'source commit', /^[a-f0-9]{40}$/);
  requireValue(cleanCommit() === sourceCommit, 'published source revision differs from prepared checkout');
  const store = s3Store(bucket, environment);
  const seed = readNameCoreSeed(environment, id);
  requireValue(
    seed.sha256 === selection.seedSha256 && JSON.stringify(resolverPins()) === JSON.stringify(selection.resolverPin),
    'name-core seed or resolver pins changed since preparation',
  );
  for (const [file, field] of [
    [rowsFile, 'rowsSha256'],
    [registrationFile, 'registrationSha256'],
  ] as const)
    requireValue(
      existsSync(file) && sha256(readFileSync(file)) === selection[field],
      `${path.basename(file)} changed since preparation`,
    );
  const resolved = resolveNameCore(
    store,
    environment,
    parseRevisionRef(selection.accounts, environment, 'accounts').ref,
    parseRevisionRef(selection.forwardingTable, environment, 'forwardingTable').ref,
    Object.fromEntries(
      Object.entries(record(selection.bridges, 'selected bridges')).map(([key, ref]) => [
        key,
        parseRevisionRef(ref, environment, 'bridge').ref,
      ]),
    ),
    parseRevisionRef(selection.channel, environment, 'channel').ref,
    seed.seed,
  );
  const { accounts, table } = resolved;
  const current = readCurrent(store, nameCoreUnit, id);
  const expected = selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'nameCore').ref;
  requireValue(sameRef(current?.ref, expected), 'name-core current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('name-core', `${environment}__${id}`, rpc);
  requireValue(release.chainId === accounts.l1ChainId, 'name-core state is on another chain than its accounts');
  const registry = accounts.contracts.nameRegistry;
  const controller = contractAddress(release, 'registrationController');
  const pins = record(selection.sipaFactoryPins, 'SIPA factory pins') as unknown as SipaFactoryPins;
  const deployed = deployedFactories(release, pins);
  const factories = Object.fromEntries(sipaTypes.map(type => [sipaFactoryContracts[type], deployed[type]]));
  const implementations = Object.fromEntries(
    sipaTypes.map(type => [
      sipaImplementationContracts[type],
      stringField(cast(rpc, factories[sipaFactoryContracts[type]]!, 'IMPLEMENTATION()(address)'), `${type} SIPA`, address)
        .toLowerCase(),
    ]),
  );
  const contracts: Required<NameCoreContracts> = {
    depositSIPAFactory: factories.depositSIPAFactory!,
    registrationSIPAFactory: factories.registrationSIPAFactory!,
    addPasskeySIPAFactory: factories.addPasskeySIPAFactory!,
    depositSIPA: implementations.depositSIPA!,
    registrationSIPA: implementations.registrationSIPA!,
    addPasskeySIPA: implementations.addPasskeySIPA!,
    namePortal: contractAddress(release, 'namePortal'),
    registrationController: controller,
    // A compile-time constant of RegistrationController, not a deployment output.
    entryPoint: stringField(cast(rpc, controller, 'ENTRY_POINT()(address)'), 'EntryPoint', address),
    resolver: contractAddress(release, 'resolver'),
    resolverVerifier: contractAddress(release, 'resolverVerifier'),
    resolverTranscript: contractAddress(release, 'resolverTranscript'),
  };
  const linked = (actual: string, expectedValue: string, what: string) =>
    requireValue(actual.toLowerCase() === expectedValue.toLowerCase(), `${what} does not match the deployed contracts`);
  for (const type of sipaTypes) {
    const factory = contracts[sipaFactoryContracts[type]];
    const implementation = contracts[sipaImplementationContracts[type]];
    linked(factory, pins[type].factory, `${type} SIPA factory pin`);
    linked(implementation, pins[type].implementation, `${type} SIPA pin`);
    linked(cast(rpc, implementation, 'SIPA_FACTORY()(address)'), factory, `${type} SIPA factory`);
    linked(cast(rpc, factory, 'FORWARDING_TABLE()(address)'), table.table, `${type} SIPA factory forwarding table`);
    linked(cast(rpc, implementation, 'FORWARDING_TABLE()(address)'), table.table, `${type} SIPA forwarding table`);
  }
  linked(contracts.namePortal, String(selection.namePortal), 'predicted NamePortal');
  linked(cast(rpc, registry, 'registrationController()(address)'), controller, 'NameRegistry controller');
  linked(cast(rpc, registry, 'resolver()(address)'), contracts.resolver, 'NameRegistry resolver');
  linked(cast(rpc, controller, 'NAME_PORTAL()(address)'), contracts.namePortal, 'NamePortal');
  linked(
    cast(rpc, contracts.namePortal, 'ACCOUNT_FACTORY()(address)'),
    accounts.contracts.accountFactory,
    'NamePortal account factory',
  );
  linked(cast(rpc, contracts.registrationSIPA, 'NAME_REGISTRY()(address)'), registry, 'RegistrationSIPA registry');
  linked(cast(rpc, contracts.addPasskeySIPA, 'ENTRY_POINT()(address)'), contracts.entryPoint, 'AddPasskeySIPA EntryPoint');
  linked(
    cast(rpc, contracts.addPasskeySIPA, 'ACCOUNT_FACTORY()(address)'),
    accounts.contracts.accountFactory,
    'AddPasskeySIPA account factory',
  );
  linked(cast(rpc, contracts.addPasskeySIPA, 'NAME_REGISTRY()(address)'), registry, 'AddPasskeySIPA registry');
  linked(cast(rpc, contracts.addPasskeySIPA, 'NAME_PORTAL()(address)'), contracts.namePortal, 'AddPasskeySIPA NamePortal');
  linked(cast(rpc, controller, 'FEE_TOKEN()(address)'), seed.seed.feeTokenAddress, 'controller fee token');
  linked(cast(rpc, controller, 'NAME_REGISTRY()(address)'), registry, 'controller registry');
  linked(cast(rpc, registry, 'owner()(address)'), String(selection.owner), 'NameRegistry owner');
  linked(cast(rpc, contracts.resolver, 'NAME_REGISTRY()(address)'), registry, 'Resolver registry');
  linked(cast(rpc, contracts.resolver, 'DEPOSIT_SIPA_FACTORY()(address)'), contracts.depositSIPAFactory, 'Resolver factory');
  linked(cast(rpc, contracts.resolver, 'VERIFIER()(address)'), contracts.resolverVerifier, 'Resolver verifier');
  linked(
    cast(rpc, controller, 'isBeneficiary(address)(bool)', [resolved.feeTokenFunder]),
    'true',
    'fee token FPC funder registration beneficiary',
  );
  // The controller allows each factory of the whitelist, the current registration factory among them, and no dropped one.
  const registration = parseRegistrationPlan(selection.registrationFactories);
  for (const factory of registration.whitelist)
    linked(cast(rpc, controller, 'isRegistrationFactory(address)(bool)', [factory]), 'true', `whitelisted ${factory}`);
  for (const factory of registration.dropped)
    linked(cast(rpc, controller, 'isRegistrationFactory(address)(bool)', [factory]), 'false', `dropped ${factory}`);
  const client = createPublicClient({ transport: http(rpc) });
  // The table routes each row to its bridge's Portal, with the fees of name-core's factories.
  const tableRows = targetTableRows(resolved.rows, seed.seed.sweepFees, deployed);
  requireValue(
    JSON.stringify(tableRows) === JSON.stringify(parseTableRows(selection.tableRows, 'selected forwarding-table rows')),
    'the forwarding-table rows changed since preparation',
  );
  for (const [key, row] of Object.entries(tableRows)) {
    const live = await readLiveRow(client, table.table as Address, row.token as Address, Object.keys(row.factories));
    requireValue(sameRow(live, liveShape(row.portal, row.factories)), `forwarding-table row ${key} on chain differs from the run`);
  }
  const depositSubsidies: Record<string, string> = {};
  const subsidyCalls: Json = {};
  for (const [key, row] of Object.entries(resolved.rows)) {
    if (!row.document.deployment.withdrawalSubsidyEnabled) continue;
    const subsidy = contractAddress(release, `depositSubsidy_${key}`).toLowerCase();
    linked(cast(rpc, subsidy, 'PORTAL()(address)'), row.portal, `row ${key} deposit subsidy Portal`);
    linked(
      cast(rpc, subsidy, 'EXECUTOR()(address)'),
      resolved.channel.executor.address,
      `row ${key} deposit subsidy executor`,
    );
    const config = await client.readContract({
      address: subsidy as Address,
      abi: depositSubsidyAbi,
      functionName: '$depositConfig',
    });
    requireValue(
      JSON.stringify(config.map(value => value.toString())) === JSON.stringify(depositConfig(row.document)),
      `row ${key} deposit config differs from its bridge seed`,
    );
    depositSubsidies[key] = subsidy;
    subsidyCalls[`setDepositConfig_${key}`] = config.map(value => value.toString());
    for (const [type, gas] of Object.entries(seed.seed.sweepGasCeilings)) {
      const [listed, ceiling] = await client.readContract({
        address: subsidy as Address,
        abi: depositSubsidyAbi,
        functionName: '$sweepGasCeilings',
        args: [contracts[sipaFactoryContracts[type as SipaType]] as Address],
      });
      requireValue(
        listed && ceiling.toString() === gas,
        `row ${key} ${type} sweep gas ceiling differs from the name-core seed`,
      );
      subsidyCalls[`setSweepGasCeiling_${key}_${type}`] = [true, gas];
    }
  }
  const calls: Json = {
    ...subsidyCalls,
    setRegistrationController: controller.toLowerCase(),
    setResolver: contracts.resolver.toLowerCase(),
  };
  const previous = current?.record;
  // A new SIPA factory retires the one it replaces, with its implementation. They stay on chain, so their SIPAs still
  // sweep. A first factory for a SIPA type replaces nothing.
  const moved =
    previous &&
    sipaContracts.some(name => {
      const earlierAt = previous.contracts[name];
      return earlierAt !== undefined && earlierAt.toLowerCase() !== contracts[name].toLowerCase();
    });
  const retired = [
    ...((previous?.retired as Json[] | undefined) ?? []),
    ...(moved
      ? [
          {
            revision: current!.ref,
            ...Object.fromEntries(
              sipaContracts.filter(name => previous.contracts[name] !== undefined).map(name => [name, previous.contracts[name]]),
            ),
          },
        ]
      : []),
  ];
  const plans = Object.fromEntries(
    ['name-core'].map(stage => {
      const ref = parseCatalogRef(
        readJson(path.join(directory, 'plans', `${stage}-plan-ref.json`), `${stage} plan reference`),
        environment,
        `${unitDirectory('nameCore', id)}/plans/${stage}/`,
      );
      fetchCatalogBytes(bucket, ref);
      return [stage, ref];
    }),
  );
  const rowsOutput = path.join(directory, 'name-core-rows.json');
  const receipt = {
    stage: 'deployed',
    requires: resolved.requires,
    sourceCommit,
    owner: stringField(selection.owner, 'owner', address),
    initialBeneficiary: stringField(selection.initialBeneficiary, 'initial beneficiary', address),
    feeTokenFunder: resolved.feeTokenFunder,
    depositSubsidies,
    tableRows,
    rowTxHashes: existsSync(rowsOutput) ? record(readJson(rowsOutput, 'row transactions').txHashes, 'row transactions') : {},
    seed: seed.seed,
    seedSha256: seed.sha256,
    resolverPin: resolverPins(),
    sipaFactoryPins: pins,
    registrationFactories: registration.whitelist,
    contracts,
    calls,
    retired,
    replaced: replacedContracts(
      previous?.contracts,
      Object.fromEntries(Object.entries(contracts).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    ),
    plans,
    observed: record(selection.observed, 'preflight observations'),
  };
  const { ref, record: published } = publishRevision(store, nameCoreUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'name-core-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}

// The accounts a name-core revision is bound to, which must still have the identity it recorded.
export function nameCoreAccounts(store: Store, nameCore: NameCoreReceipt): AccountsReceipt {
  return readRequired(store, accountsUnit, nameCore.requires, 'accounts');
}

// The name-core seed a revision recorded.
export function nameCoreSeed(nameCore: NameCoreReceipt): NameCoreSeed {
  return parseNameCoreSeedDocument({ deployment: nameCore.seed }, { recorded: true });
}
