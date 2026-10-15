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
import { type BridgeSeedDocument, deploymentSeedSha256, parseSeed, parseSeedDocument, seedFile } from '../bridge/parse_bridge_seed.js';
import { address, bytes32, cleanCommit, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { environmentName, rollupVersionPattern } from '../lib/environment.js';
import { waitForReceipt } from '../lib/l1_receipt.js';
import { type CatalogRef, fetchCatalogBytes, parseCatalogRef, sha256 } from '../lib/s3_catalog_store.js';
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
import { type NameCoreReceipt, nameCoreAccounts, nameCoreSeed, readNameCore } from '../names/name_core.js';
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

// The intents of SIPABase.Intent that a row can list, by their seed names.
export const intentNumbers = { deposit: 1, registration: 2, updateMetadata: 3 } as const;
export type IntentName = keyof typeof intentNumbers;
const intentNames = Object.keys(intentNumbers) as IntentName[];

export type IntentFees = { sweepTip: string; beneficiaryFee: string };
export type RowIntents = Partial<Record<IntentName, IntentFees>>;
export type ForwardingTableSeed = { beneficiary: string; rows: Record<string, { intents: RowIntents }> };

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
    Object.keys(document).length === 2 && 'beneficiary' in document && 'rows' in document,
    'forwarding-table seed must contain only beneficiary and rows',
  );
  const beneficiary = stringField(document.beneficiary, 'forwarding-table beneficiary', address);
  requireValue(beneficiary.toLowerCase() !== zeroAddress, 'forwarding-table beneficiary must not be zero');
  const rows = record(document.rows, 'forwarding-table rows');
  requireValue(Object.keys(rows).length > 0, 'forwarding-table seed must list at least one row');
  return {
    beneficiary,
    rows: Object.fromEntries(
      Object.entries(rows).map(([key, row]) => {
        requireValue(rowKeyPattern.test(key), `forwarding-table row key must match ${rowKeyPattern}: ${key}`);
        const r = record(row, `row ${key}`);
        requireValue(Object.keys(r).length === 1 && 'intents' in r, `row ${key} must contain only intents`);
        return [key, { intents: parseIntents(r.intents, `row ${key} intents`) }];
      }),
    ),
  };
}

export function forwardingTableSeedFile(environment: string, id: string): string {
  stringField(environment, 'environment', environmentName);
  parseUnitId('forwardingTable', id);
  return path.join(root, 'environments/deployments/seeds', environment, 'forwarding-tables', `${id}.json`);
}

export function readForwardingTableSeed(environment: string, id: string): { seed: ForwardingTableSeed; sha256: string } {
  const file = forwardingTableSeedFile(environment, id);
  requireValue(existsSync(file), `missing checked-in forwarding-table seed: ${file}`);
  const bytes = readFileSync(file);
  return { seed: parseForwardingTableSeedDocument(parseJson(bytes, 'forwarding-table seed')), sha256: sha256(bytes) };
}

export type ForwardingRow = {
  bridge: string;
  token: string;
  portal: string;
  intents: RowIntents;
  depositSubsidy: string | null;
};

export type ForwardingTableBody = Json & {
  owner: string;
  rollupVersion: string;
  // The table address. A row change keeps it, so the deposit addresses of the users do not move.
  table: string;
  // The constructor's beneficiary, so it is fixed for the ID; `beneficiary` is the current one.
  initialBeneficiary: string;
  beneficiary: string;
  feeToken: string;
  feeTokenFunder: string;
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
          depositSubsidy:
            r.depositSubsidy === null ? null : stringField(r.depositSubsidy, `row ${key} deposit subsidy`, address).toLowerCase(),
        },
      ];
    }),
  );
}

// The table that routes the sweeps of every SIPA on it, for one rollup version. The owner, the rollup version and the
// first beneficiary are constructor inputs, so they are fixed for the ID, and so is the table address. The rows and
// the beneficiary can change under the same ID: each row names its bridge by identity, so a new bridge for a token is
// a new revision of the same table.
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
    requireDependency(requires, 'nameCore', 'nameCore', 'identity');
    const rows = parseRows(r.rows);
    for (const [key, row] of Object.entries(rows)) {
      const upstream = requireDependency(requires, bridgeRole(key), 'bridge', 'identity');
      requireValue(upstream.id === row.bridge, `requires.${bridgeRole(key)} is not the bridge of row ${key}`);
    }
    const roles = ['nameCore', ...Object.keys(rows).map(bridgeRole)];
    requireValue(
      Object.keys(requires).every(role => roles.includes(role)),
      'a forwarding table requires only its name-core and the bridges of its rows',
    );
    return {
      ...r,
      owner: stringField(r.owner, 'forwarding-table owner', address),
      rollupVersion: stringField(r.rollupVersion, 'forwarding-table rollup version', rollupVersionPattern),
      table: stringField(r.table, 'forwarding table', address).toLowerCase(),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address).toLowerCase(),
      beneficiary: stringField(r.beneficiary, 'forwarding-table beneficiary', address).toLowerCase(),
      feeToken: stringField(r.feeToken, 'fee token', address).toLowerCase(),
      feeTokenFunder: stringField(r.feeTokenFunder, 'fee token FPC funder', address).toLowerCase(),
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

// The row whose token is the registration fee token. Registration and metadata updates settle in that token.
export function feeTokenRow(table: { rows: Record<string, { token: string }> }, feeToken: string): string {
  const keys = Object.entries(table.rows)
    .filter(([, row]) => row.token.toLowerCase() === feeToken.toLowerCase())
    .map(([key]) => key);
  requireValue(keys.length === 1, `the forwarding table does not list the fee token ${feeToken}`);
  return keys[0]!;
}

type Bridges = Record<string, { ref: CatalogRef; bridge: BridgeReceipt; document: BridgeSeedDocument; token: string }>;

type Resolved = {
  nameCore: NameCoreReceipt;
  nameCoreRef: CatalogRef;
  bridges: Bridges;
  rollupVersion: string;
  requires: Requires;
};

// The name-core and the bridges that a table run serves. Every bridge is on the L1 of the name-core and on one L2,
// and every row has its own token.
export function resolveForwardingTable(
  store: Store,
  environment: string,
  nameCoreRef: CatalogRef,
  bridgeRefs: Record<string, CatalogRef>,
): Resolved {
  const nameCore = readNameCore(store, nameCoreRef);
  const accounts = nameCoreAccounts(store, nameCore);
  requireValue(Object.keys(bridgeRefs).length > 0, 'a forwarding table needs at least one bridge');
  const bridges: Bridges = {};
  for (const [key, ref] of Object.entries(bridgeRefs)) {
    requireValue(rowKeyPattern.test(key), `invalid forwarding-table row key: ${key}`);
    const bridge = readBridge(store, ref);
    requireCurrentRevision(store, bridgeUnit, bridge.id, ref, `bridge ${bridge.id} reference is not its current revision`);
    requireValue(
      accounts.l1ChainId === bridge.l1ChainId &&
        String(accounts.l1GenesisHash).toLowerCase() === bridge.l1GenesisHash.toLowerCase(),
      `bridge ${bridge.id} is on another L1 chain than the name-core accounts`,
    );
    const document = parseSeedDocument(parseJson(readFileSync(seedFile(environment, bridge.id)), 'bridge seed'));
    requireValue(
      deploymentSeedSha256(document) === bridge.seed.sha256,
      `checked-in seed of ${bridge.id} differs from its bridge receipt`,
    );
    const token = parseSeed(store.fetch(bridge.seed)).underlyingAddress.toLowerCase();
    bridges[key] = { ref, bridge, document, token };
  }
  const versions = new Set(Object.values(bridges).map(item => item.bridge.rollupVersion));
  requireValue(versions.size === 1, 'the bridges of a forwarding table are on more than one rollup version');
  const tokens = Object.values(bridges).map(item => item.token);
  requireValue(new Set(tokens).size === tokens.length, 'two rows of a forwarding table have the same token');
  const ids = Object.values(bridges).map(item => item.bridge.id);
  requireValue(new Set(ids).size === ids.length, 'two rows of a forwarding table name the same bridge');
  return {
    nameCore,
    nameCoreRef,
    bridges,
    rollupVersion: [...versions][0]!,
    requires: {
      nameCore: dependency('identity', nameCoreRef, nameCore),
      ...Object.fromEntries(
        Object.entries(bridges).map(([key, item]) => [bridgeRole(key), dependency('identity', item.ref, item.bridge)]),
      ),
    },
  };
}

function refFile(file: string, environment: string, kind: 'nameCore' | 'bridge'): CatalogRef {
  return parseRevisionRef(parseJson(readFileSync(file), file), environment, kind).ref;
}

function bridgeRefsFile(file: string, environment: string): Record<string, CatalogRef> {
  const value = record(parseJson(readFileSync(file), file), 'bridge references');
  return Object.fromEntries(
    Object.entries(value).map(([key, ref]) => [key, parseRevisionRef(ref, environment, 'bridge').ref]),
  );
}

function hclString(value: string): string {
  return JSON.stringify(value);
}

// The Etherplan resources of one row: its Portal, and when the bridge enables subsidies, its deposit subsidy and the
// subsidy's config. The deployer writes them, because Etherplan has no loops.
export function rowResources(key: string, row: {
  portal: string;
  portalCodeHash: string;
  token: string;
  subsidy: { priceFeed: string; priceFeedCodeHash: string; config: string[] } | null;
}): string {
  const lines = [
    `# Row ${key}. prepare_forwarding_table writes this file.`,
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
  ];
  if (!row.subsidy) return `${lines.join('\n')}\n`;
  const config = `[${row.subsidy.config.map(hclString).join(', ')}]`;
  lines.push(
    '',
    `resource "external" "priceFeed_${key}" {`,
    `  address = ${hclString(row.subsidy.priceFeed)}`,
    `  code_hash = ${hclString(row.subsidy.priceFeedCodeHash)}`,
    '}',
    '',
    `resource "contract" "depositSubsidy_${key}" {`,
    '  artifact = "../../dist/l1_stealth_deposit/artifacts/DepositSubsidy.sol/DepositSubsidy.json"',
    '  source = "src/periphery/DepositSubsidy.sol"',
    '  name = "DepositSubsidy"',
    '  salt = derive',
    `  args = [var.owner, externals.portal_${key}.address, externals.priceFeed_${key}.address, var.sipaFactoryAddress]`,
    `  after = [externals.portal_${key}, externals.priceFeed_${key}]`,
    '}',
    '',
    `resource "check" "depositSubsidy_${key}State" {`,
    `  target = contracts.depositSubsidy_${key}`,
    '  owner = var.owner',
    `  PORTAL = externals.portal_${key}.address`,
    `  TOKEN = ${hclString(row.token)}`,
    '  ROLLUP_VERSION = var.rollupVersion',
    '  SIPA_FACTORY = var.sipaFactoryAddress',
    `  PRICE_FEED = externals.priceFeed_${key}.address`,
    '}',
    '',
    `variable "previousDepositConfig_${key}" {`,
    '  type = list(string)',
    '  default = ["0", "0", "0", "0", "0"]',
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
  );
  return `${lines.join('\n')}\n`;
}

export const rowsFile = path.join(root, 'etherplan/forwarding-table/rows.ethp');

function depositConfig(document: BridgeSeedDocument): string[] {
  const d = document.policies.deposits;
  return [d.approximateMinProfit, d.max, d.minFee, d.minCreditedAmount, d.overheadGas];
}

function requireLive(actual: unknown, expected: unknown, name: string): void {
  requireValue(String(actual).toLowerCase() === String(expected).toLowerCase(), `${name} differs: ${String(actual)}`);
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
    environment,
    refFile(nameCoreFile, environment, 'nameCore'),
    bridgeRefsFile(bridgesFile, environment),
  );
  const { nameCore, bridges, rollupVersion } = resolved;
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  const keys = Object.keys(seed.rows).sort();
  requireValue(
    JSON.stringify(keys) === JSON.stringify(Object.keys(bridges).sort()),
    `the forwarding-table seed rows (${keys.join(', ')}) differ from the bridges of the run ` +
      `(${Object.keys(bridges).sort().join(', ')})`,
  );
  const accounts = nameCoreAccounts(store, nameCore);
  const owner = nameOwner(environment);
  requireValue(owner.toLowerCase() === accounts.owner.toLowerCase(), 'NAME_OWNER is not the accounts owner');
  const current = readCurrent(store, forwardingTableUnit, id);
  const initialBeneficiary = current?.record.initialBeneficiary ?? seed.beneficiary.toLowerCase();
  requireAnchor(
    forwardingTableUnit,
    current,
    { owner, rollupVersion, initialBeneficiary, table: current?.record.table ?? zeroAddress } as ForwardingTableBody,
    resolved.requires,
  );
  // A SIPA on this table can hold any listed token, so a row stays once it is listed.
  const dropped = Object.keys(current?.record.rows ?? {}).filter(key => !(key in seed.rows));
  requireValue(
    dropped.length === 0,
    `the forwarding-table seed drops rows ${dropped.join(', ')}; removing a row is not supported`,
  );
  const registration = nameCoreSeed(nameCore);
  const feeToken = registration.feeTokenAddress;
  const feeKey = feeTokenRow({ rows: Object.fromEntries(Object.entries(bridges).map(([key, b]) => [key, { token: b.token }])) }, feeToken);
  for (const intent of ['registration', 'updateMetadata'] as const) {
    requireValue(seed.rows[feeKey]!.intents[intent], `row ${feeKey} has the fee token, so it must list ${intent}`);
  }
  // A registration deposits its minimum less the registration fee into the fee token's Portal.
  const feeBridge = bridges[feeKey]!.bridge;
  requireValue(
    BigInt(registration.registrationMin) <= BigInt(feeBridge.txAmountCap),
    `registration minimum exceeds the transaction amount cap of ${feeBridge.id}`,
  );
  requireValue(
    BigInt(registration.registrationMin) < BigInt(parseSeed(store.fetch(feeBridge.seed)).globalLimit),
    `registration minimum exceeds the global limit of ${feeBridge.id}`,
  );
  requireValue(
    BigInt(registration.registrationFee) >= BigInt(seed.rows[feeKey]!.intents.registration!.sweepTip),
    `registration fee is below the registration sweep tip of row ${feeKey}`,
  );
  const feeTokenFunder = feeBridge.fpcFunder.toLowerCase();
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  // Registration fees are paid in the fee token; a funder that converts another token would strand them.
  requireLive(liveCall(rpc, feeTokenFunder, 'inputToken()(address)'), feeToken, 'fee token FPC funder input');
  for (const [key, { bridge, token }] of Object.entries(bridges)) {
    requireLive(liveCodeHash(bridge.portal, rpc), bridge.portalDeployment.codeHash, `row ${key} Portal code hash`);
    requireLive(liveCall(rpc, bridge.portal, 'UNDERLYING()(address)'), token, `row ${key} Portal underlying`);
    requireLive(
      liveCall(rpc, bridge.portal, 'ROLLUP_VERSION()(uint256)').split(' ')[0],
      rollupVersion,
      `row ${key} Portal rollup version`,
    );
  }
  const sipaFactory = nameCore.contracts.sipaFactory;
  writeFileSync(
    path.join(directory, 'forwarding-table.ethpvars'),
    ethpvars({
      chainId: Object.values(bridges)[0]!.bridge.l1ChainId,
      owner,
      rollupVersion,
      initialBeneficiary,
      beneficiary: seed.beneficiary,
      sipaFactoryAddress: sipaFactory,
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    rowsFile,
    keys
      .map(key => {
        const { bridge, document, token } = bridges[key]!;
        const subsidy = document.deployment.withdrawalSubsidyEnabled
          ? {
              priceFeed: document.deployment.withdrawalPriceFeedAddress,
              priceFeedCodeHash: document.deployment.withdrawalPriceFeedCodeHash,
              config: depositConfig(document),
            }
          : null;
        return rowResources(key, { portal: bridge.portal, portalCodeHash: bridge.portalDeployment.codeHash, token, subsidy });
      })
      .join('\n'),
  );
  // The values the repoint calls left at the last publish; a repoint must start from them.
  writeJson(path.join(directory, 'forwarding-table-calls.json'), current?.record.calls ?? {});
  writeJson(path.join(directory, 'forwarding-table-selection.json'), {
    nameCore: resolved.nameCoreRef,
    bridges: Object.fromEntries(Object.entries(bridges).map(([key, item]) => [key, item.ref])),
    requires: resolved.requires,
    owner,
    rollupVersion,
    initialBeneficiary,
    feeToken,
    feeTokenFunder,
    seed,
    seedSha256,
    rowsSha256: sha256(readFileSync(rowsFile)),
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
  'struct IntentFees { uint8 intent; uint128 beneficiaryFee; uint128 sweepTip; }',
  'function $rows(address token) view returns (address portal)',
  'function rowFor(address token, uint8 intent) view returns (address portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip)',
  'function setRow(address token, address portal, IntentFees[] intents)',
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
  return a.portal.toLowerCase() === b.portal.toLowerCase() && canonicalIntents(a.intents) === canonicalIntents(b.intents);
}

const emptyRow: LiveRow = { portal: zeroAddress, intents: {} };

export type RowWrite = { key: string; token: string; target: LiveRow; recorded: LiveRow | undefined };

// Writes each row that differs from its target. A row must still hold what the current receipt recorded (or
// nothing, for a new row); anything else changed outside the deployer. Returns the transaction of each written row.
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
    const intents = intentNames
      .filter(name => target.intents[name])
      .map(name => ({
        intent: intentNumbers[name],
        beneficiaryFee: BigInt(target.intents[name]!.beneficiaryFee),
        sweepTip: BigInt(target.intents[name]!.sweepTip),
      }));
    const request = {
      address: table,
      abi: tableAbi,
      functionName: 'setRow',
      args: [token as Address, target.portal as Address, intents],
    } as const;
    await client.simulateContract({ ...request, account });
    const hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    const receipt = await waitForReceipt(client, hash);
    requireValue(receipt.status === 'success', `setRow for row ${key} failed: ${hash}`);
    requireValue(sameRow(await readLiveRow(client, table, token as Address), target), `row ${key} did not update`);
    txHashes[key] = hash;
    console.error(`Row ${key}: ${token} -> ${target.portal} (${hash})`);
  }
  return txHashes;
}

const approvalAbi = parseAbi([
  'function approvedTable(address table) view returns (bool)',
  'function blessTable(address table)',
  'function isBeneficiary(address beneficiary) view returns (bool)',
  'function addBeneficiary(address beneficiary) returns (uint256)',
]);

// Approves the table on the SIPAFactory and adds the fee token's FPC funder as a registration beneficiary. Both are
// add-only, so a call is sent only when the chain does not hold it yet. Returns the transactions it sent.
export async function approveTable(
  client: PublicClient,
  wallet: WalletClient,
  args: { sipaFactory: string; registrationController: string; table: string; feeTokenFunder: string },
): Promise<Record<string, string>> {
  const account = wallet.account!;
  const txHashes: Record<string, string> = {};
  const steps = [
    { name: 'blessTable', at: args.sipaFactory, getter: 'approvedTable', method: 'blessTable', value: args.table },
    {
      name: 'addFeeTokenBeneficiary',
      at: args.registrationController,
      getter: 'isBeneficiary',
      method: 'addBeneficiary',
      value: args.feeTokenFunder,
    },
  ] as const;
  for (const step of steps) {
    const read = () =>
      client.readContract({
        address: step.at as Address,
        abi: approvalAbi,
        functionName: step.getter,
        args: [step.value as Address],
      });
    if (await read()) continue;
    const request = { address: step.at as Address, abi: approvalAbi, functionName: step.method, args: [step.value as Address] } as const;
    await client.simulateContract({ ...request, account });
    const hash = await wallet.writeContract({ ...request, chain: wallet.chain, account });
    const receipt = await waitForReceipt(client, hash);
    requireValue(receipt.status === 'success', `${step.name} failed: ${hash}`);
    requireValue(await read(), `${step.name} did not take effect`);
    txHashes[step.name] = hash;
    console.error(`${step.name}: ${step.value} (${hash})`);
  }
  return txHashes;
}

// set_forwarding_rows OUTPUT_DIR BUCKET ENVIRONMENT FORWARDING_TABLE_ID: writes each row that differs from the seed,
// then approves the table on the name-core SIPAFactory and adds the fee token's FPC funder as a beneficiary.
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
  const txHashes = await writeRows(client, wallet, table, rows);
  const nameCore = readNameCore(store, parseRevisionRef(selection.nameCore, environment, 'nameCore').ref);
  Object.assign(
    txHashes,
    await approveTable(client, wallet, {
      sipaFactory: nameCore.contracts.sipaFactory,
      registrationController: nameCore.contracts.registrationController,
      table,
      feeTokenFunder: stringField(selection.feeTokenFunder, 'fee token FPC funder', address),
    }),
  );
  writeJson(path.join(directory, 'forwarding-table-rows.json'), { txHashes });
  console.log(JSON.stringify({ table, txHashes }, null, 2));
}

const depositConfigAbi = parseAbi([
  'function $depositConfig() view returns (uint256, uint256, uint256, uint256, uint256)',
]);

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
  const bridgeRefs = Object.fromEntries(
    Object.entries(record(selection.bridges, 'selected bridges')).map(([key, ref]) => [
      key,
      parseRevisionRef(ref, environment, 'bridge').ref,
    ]),
  );
  const resolved = resolveForwardingTable(
    store,
    environment,
    parseRevisionRef(selection.nameCore, environment, 'nameCore').ref,
    bridgeRefs,
  );
  const { seed, sha256: seedSha256 } = readForwardingTableSeed(environment, id);
  requireValue(seedSha256 === selection.seedSha256, 'forwarding-table seed changed since preparation');
  requireValue(
    existsSync(rowsFile) && sha256(readFileSync(rowsFile)) === selection.rowsSha256,
    'the generated rows changed since preparation',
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
  const { nameCore } = resolved;
  const client = createPublicClient({ transport: http(rpc) });
  requireLive(liveCall(rpc, table, 'owner()(address)'), owner, 'forwarding-table owner');
  requireLive(liveCall(rpc, table, 'ROLLUP_VERSION()(uint256)').split(' ')[0], resolved.rollupVersion, 'table rollup version');
  requireLive(liveCall(rpc, table, '$beneficiary()(address)'), seed.beneficiary, 'table beneficiary');
  requireLive(
    liveCall(rpc, nameCore.contracts.sipaFactory, 'approvedTable(address)(bool)', [table]),
    'true',
    'table approval on the SIPAFactory',
  );
  const feeTokenFunder = stringField(selection.feeTokenFunder, 'fee token FPC funder', address);
  requireLive(
    liveCall(rpc, nameCore.contracts.registrationController, 'isBeneficiary(address)(bool)', [feeTokenFunder]),
    'true',
    'fee token FPC funder registration beneficiary',
  );
  const rows: Record<string, ForwardingRow> = {};
  const calls: Json = { setBeneficiary: seed.beneficiary.toLowerCase() };
  for (const [key, { bridge, token, document }] of Object.entries(resolved.bridges)) {
    const live = await readLiveRow(client, table as Address, token as Address);
    requireValue(
      sameRow(live, { portal: bridge.portal, intents: seed.rows[key]!.intents }),
      `row ${key} on chain differs from the seed`,
    );
    const subsidyId = `contract:depositSubsidy_${key}`;
    const depositSubsidy = release.addresses[subsidyId] ? contractAddress(release, `depositSubsidy_${key}`).toLowerCase() : null;
    requireValue(
      (depositSubsidy !== null) === document.deployment.withdrawalSubsidyEnabled,
      `row ${key} deposit subsidy does not match its bridge seed`,
    );
    if (depositSubsidy) {
      requireLive(liveCall(rpc, depositSubsidy, 'PORTAL()(address)'), bridge.portal, `row ${key} subsidy Portal`);
      requireLive(
        liveCall(rpc, depositSubsidy, 'SIPA_FACTORY()(address)'),
        nameCore.contracts.sipaFactory,
        `row ${key} subsidy factory`,
      );
      const config = await client.readContract({
        address: depositSubsidy as Address,
        abi: depositConfigAbi,
        functionName: '$depositConfig',
      });
      requireValue(
        JSON.stringify(config.map(value => value.toString())) === JSON.stringify(depositConfig(document)),
        `row ${key} deposit config differs from the bridge seed`,
      );
      calls[`setDepositConfig_${key}`] = config.map(value => value.toString());
    }
    rows[key] = { bridge: bridge.id, token, portal: bridge.portal.toLowerCase(), intents: seed.rows[key]!.intents, depositSubsidy };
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
    beneficiary: seed.beneficiary.toLowerCase(),
    feeToken: stringField(selection.feeToken, 'fee token', address).toLowerCase(),
    feeTokenFunder: feeTokenFunder.toLowerCase(),
    seed,
    seedSha256,
    rows,
    calls,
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
