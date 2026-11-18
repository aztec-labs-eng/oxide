import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Address, createPublicClient, http, parseAbi } from 'viem';

import {
  type BridgeSeedDocument,
  deploymentSeedSha256,
  parseSeed,
  readSeedDocument,
} from '../bridge/parse_bridge_seed.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import { completedWorkspaceContracts, workspaceUnitState } from '../etherplan/workspace_verification.js';
import {
  type ForwardingTableReceipt,
  type IntentName,
  feeTokenRow,
  forwardingTableBridges,
  intentNumbers,
  readForwardingTable,
  requireLive,
} from '../forwarding_table/forwarding_table.js';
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
import { environmentChain, environmentName, requireSameL2 } from '../lib/environment.js';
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
  readRequired,
  requireAnchor,
  requireDependency,
  requireSatisfied,
  s3Store,
  sameIdentity,
  sameRef,
  unitDirectory,
} from '../lib/unit_record.js';
import { type AccountsReceipt, accountsUnit, readAccounts } from './accounts.js';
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
} from './common.js';

type Json = Record<string, unknown>;
const decimal = /^(0|[1-9][0-9]*)$/;

// The name-core seed: the registration fee token and the registration terms, which the controller takes as
// constructor inputs, and the sweep gas ceiling of each intent, which name-core sets on every deposit subsidy. Sweep
// fees are per token, so the forwarding table holds them.
export type NameCoreSeed = {
  feeTokenAddress: string;
  feeTokenCodeHash: string;
  registrationMin: string;
  registrationFee: string;
  sweepGasCeilings: SweepGasCeilings;
};

// The sweep gas ceilings, by the intent names of the forwarding table.
export type SweepGasCeilings = Partial<Record<IntentName, string>>;

const seedFields = ['feeTokenAddress', 'feeTokenCodeHash', 'registrationMin', 'registrationFee', 'sweepGasCeilings'];

function positive(value: unknown, name: string): string {
  const text = stringField(value, name, decimal);
  requireValue(BigInt(text) > 0n, `${name} must be positive`);
  return text;
}

// A ceiling of 0 stops the subsidy of an intent. Deposits and registrations must keep a subsidy.
const subsidizedIntents: readonly IntentName[] = ['deposit', 'registration'];

function parseSweepGasCeilings(value: unknown): SweepGasCeilings {
  const ceilings = record(value, 'sweep gas ceilings');
  requireValue(Object.keys(ceilings).length > 0, 'sweep gas ceilings must list an intent');
  for (const name of Object.keys(ceilings))
    requireValue(name in intentNumbers, `sweep gas ceilings list an unknown intent: ${name}`);
  return Object.fromEntries(
    (Object.keys(intentNumbers) as IntentName[])
      .filter(name => name in ceilings)
      .map(name => {
        const field = `${name} sweep gas ceiling`;
        return [
          name,
          subsidizedIntents.includes(name)
            ? positive(ceilings[name], field)
            : stringField(ceilings[name], field, decimal),
        ];
      }),
  );
}

// A revision recorded before the seed held the sweep gas ceilings has none; a checked-in seed must hold them.
export function parseNameCoreSeedDocument(value: unknown, { recorded = false } = {}): NameCoreSeed {
  const document = record(value, 'name-core seed');
  requireValue(
    Object.keys(document).length === 1 && 'deployment' in document,
    'name-core seed must contain only deployment',
  );
  const d = record(document.deployment, 'name-core seed deployment');
  const required =
    recorded && !('sweepGasCeilings' in d) ? seedFields.filter(key => key !== 'sweepGasCeilings') : seedFields;
  requireValue(
    Object.keys(d).every(key => seedFields.includes(key)) && required.every(key => key in d),
    'name-core seed deployment has missing or unexpected fields',
  );
  const seed: NameCoreSeed = {
    feeTokenAddress: stringField(d.feeTokenAddress, 'fee token', address).toLowerCase(),
    feeTokenCodeHash: stringField(d.feeTokenCodeHash, 'fee token code hash', bytes32).toLowerCase(),
    registrationMin: positive(d.registrationMin, 'registration minimum'),
    registrationFee: positive(d.registrationFee, 'registration fee'),
    sweepGasCeilings: 'sweepGasCeilings' in d ? parseSweepGasCeilings(d.sweepGasCeilings) : {},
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
  sipaFactory: string;
  depositSIPA: string;
  registrationSIPA: string;
  // Only a revision recorded before UserOpSIPA was removed has one. The factory of that revision keeps it blessed.
  userOpSIPA?: string;
  // A revision recorded before the add-passkey SIPA has none.
  addPasskeySIPA?: string;
  namePortal: string;
  registrationController: string;
  entryPoint: string;
  resolver: string;
  resolverVerifier: string;
  resolverTranscript: string;
};

// The SIPA implementations, by their Solidity `Intent` (`Intent.sol`). A new one repoints its intent; the factory keeps blessing the
// earlier one.
const implementationIntents = { depositSIPA: 1, registrationSIPA: 2, addPasskeySIPA: 4 } as const;
const implementations = Object.keys(implementationIntents) as (keyof typeof implementationIntents)[];
// The SIPA implementations that only earlier revisions recorded. A revision after them retires them.
const removedImplementations = ['userOpSIPA'] as const;

export type NameCoreBody = Json & {
  owner: string;
  initialBeneficiary: string;
  // The table the SIPAs route through, approved on the factory, and the FPC funder of its fee token row.
  forwardingTable: string;
  feeTokenFunder: string;
  // The deposit subsidy of each row whose bridge enables subsidies. Each pays only the sweeps that the channel's
  // OperationExecutor relays.
  depositSubsidies: Record<string, string>;
  // The SIPAFactory's Etherplan generation. Raising it deploys a new factory, for a change to the factory's own code.
  sipaFactoryGeneration: number;
  contracts: NameCoreContracts;
  calls: Json;
};

export function parseGeneration(value: unknown, name: string): number {
  if (value === undefined) return 0;
  requireValue(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    `${name} must be a whole number`,
  );
  return value;
}

export type NameCoreReceipt = UnitRecord<NameCoreBody>;

function parseContracts(value: unknown): NameCoreContracts {
  const c = record(value, 'name-core contracts');
  const at = (name: keyof NameCoreContracts) => stringField(c[name], `name-core ${name}`, address);
  return {
    sipaFactory: at('sipaFactory'),
    depositSIPA: at('depositSIPA'),
    registrationSIPA: at('registrationSIPA'),
    ...(c.userOpSIPA === undefined ? {} : { userOpSIPA: at('userOpSIPA') }),
    ...(c.addPasskeySIPA === undefined ? {} : { addPasskeySIPA: at('addPasskeySIPA') }),
    namePortal: at('namePortal'),
    registrationController: at('registrationController'),
    entryPoint: at('entryPoint'),
    resolver: at('resolver'),
    resolverVerifier: at('resolverVerifier'),
    resolverTranscript: at('resolverTranscript'),
  };
}

// The replaceable name contracts and the SIPA implementations. They are bound to their accounts: every contract here
// points at that NameRegistry. The SIPAs route through a forwarding table: name-core approves it on the factory,
// allowlists its fee token's FPC funder and holds the deposit subsidy of each row, so it follows each table revision.
// The deposit subsidies take the channel's OperationExecutor as a constructor input, so name-core binds a channel on
// the table's L2: a new channel is a new set of subsidies. The controller's initial beneficiary is a constructor
// input, so it is fixed for the ID. Revisions from before the forwarding table require the bridge their SIPAs served
// in its place; they still parse.
export const nameCoreUnit: UnitSpec<NameCoreBody> = {
  kind: 'nameCore',
  stages: ['deployed'],
  anchoredBy: ['accounts'],
  fixed: body => ({ initialBeneficiary: body.initialBeneficiary }),
  facts: ({ sourceCommit: _commit, plans: _plans, observed: _observed, ...facts }) => facts,
  parseBody: (r, { requires }) => {
    requireDependency(requires, 'accounts', 'accounts', 'identity');
    const legacy = Boolean(requires.bridge);
    if (legacy) requireDependency(requires, 'bridge', 'bridge', 'identity');
    else requireDependency(requires, 'forwardingTable', 'forwardingTable', 'exact');
    // A name-core published before the deposit subsidy took the executor as a constructor input has no channel.
    if (requires.channel) requireDependency(requires, 'channel', 'channel', 'identity');
    const subsidies = record(r.depositSubsidies ?? {}, 'deposit subsidies');
    return {
      ...r,
      owner: stringField(r.owner, 'name-core owner', address),
      initialBeneficiary: stringField(r.initialBeneficiary, 'initial beneficiary', address),
      forwardingTable: legacy ? '' : stringField(r.forwardingTable, 'forwarding table', address).toLowerCase(),
      feeTokenFunder: legacy ? '' : stringField(r.feeTokenFunder, 'fee token FPC funder', address).toLowerCase(),
      depositSubsidies: Object.fromEntries(
        Object.entries(subsidies).map(([key, at]) => [
          key,
          stringField(at, `row ${key} deposit subsidy`, address).toLowerCase(),
        ]),
      ),
      sipaFactoryGeneration: parseGeneration(r.sipaFactoryGeneration, 'SIPAFactory generation'),
      contracts: parseContracts(r.contracts),
      calls: record(r.calls, 'recorded calls'),
    };
  },
};

export function readNameCore(store: Store, ref: unknown): NameCoreReceipt {
  return readRecord(store, nameCoreUnit, ref);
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

type TableRow = { portal: string; portalCodeHash: string; token: string; document: BridgeSeedDocument };

type Resolved = {
  accounts: AccountsReceipt;
  accountsRef: CatalogRef;
  table: ForwardingTableReceipt;
  tableRef: CatalogRef;
  channel: ChannelReceipt;
  channelRef: CatalogRef;
  rows: Record<string, TableRow>;
  feeTokenFunder: string;
  requires: Requires;
};

// The accounts, the forwarding table and the channel a name-core run serves, with the bridge seed of each row. The
// table's fee token row must take registrations, and its Portal must take a registration's
// minimum. The channel must be on the table's L2, because the deposit subsidies pay only its executor's relays.
export function resolveNameCore(
  store: Store,
  environment: string,
  accountsRef: CatalogRef,
  tableRef: CatalogRef,
  channelRef: CatalogRef,
  seed: NameCoreSeed,
): Resolved {
  const accounts = readAccounts(store, accountsRef);
  const table = readForwardingTable(store, tableRef);
  const channel = readRecord(store, channelUnit, channelRef) as ChannelReceipt;
  const bridges = forwardingTableBridges(store, table);
  const rows: Record<string, TableRow> = {};
  for (const [key, bridge] of Object.entries(bridges)) {
    requireValue(
      accounts.l1ChainId === bridge.l1ChainId &&
        String(accounts.l1GenesisHash).toLowerCase() === bridge.l1GenesisHash.toLowerCase(),
      `bridge ${bridge.id} is on another L1 chain than the accounts`,
    );
    requireSameL2(channel, bridge, 'channel is on another L2 than the forwarding table');
    const factory = parseSeed(store.fetch(bridge.seed)).bridgeFactory;
    const document = readSeedDocument(environment, bridge.id, factory);
    requireValue(
      deploymentSeedSha256(document) === bridge.seed.sha256,
      `checked-in seed of ${bridge.id} differs from its bridge receipt`,
    );
    rows[key] = {
      portal: bridge.portal.toLowerCase(),
      portalCodeHash: bridge.portalDeployment.codeHash,
      token: table.rows[key]!.token,
      document,
    };
  }
  // A deposit subsidy pays nothing for an intent with no ceiling.
  for (const [key, row] of Object.entries(table.rows))
    for (const name of Object.keys(row.intents))
      requireValue(
        name in seed.sweepGasCeilings,
        `row ${key} lists ${name}, but the seed has no ${name} sweep gas ceiling`,
      );
  const feeKey = feeTokenRow(table, seed.feeTokenAddress);
  const feeRow = table.rows[feeKey]!;
  requireValue(feeRow.intents.registration, `row ${feeKey} has the fee token, so it must list registration`);
  // A registration deposits its minimum less the registration fee into the fee token's Portal.
  const feeBridge = bridges[feeKey]!;
  requireValue(
    BigInt(seed.registrationMin) <= BigInt(feeBridge.txAmountCap),
    `registration minimum exceeds the transaction amount cap of ${feeBridge.id}`,
  );
  requireValue(
    BigInt(seed.registrationMin) < BigInt(parseSeed(store.fetch(feeBridge.seed)).globalLimit),
    `registration minimum exceeds the global limit of ${feeBridge.id}`,
  );
  requireValue(
    BigInt(seed.registrationFee) >= BigInt(feeRow.intents.registration!.sweepTip),
    `registration fee is below the registration sweep tip of row ${feeKey}`,
  );
  return {
    accounts,
    accountsRef,
    table,
    tableRef,
    channel,
    channelRef,
    rows,
    feeTokenFunder: feeBridge.fpcFunder.toLowerCase(),
    requires: {
      accounts: dependency('identity', accountsRef, accounts),
      forwardingTable: dependency('exact', tableRef, table),
      channel: dependency('identity', channelRef, channel),
    },
  };
}

function hclString(value: string): string {
  return JSON.stringify(value);
}

// The deposit subsidy of one row, its Portal and price feed, and the subsidy's config and sweep gas ceilings. The
// deployer writes them, because Etherplan has no loops.
export function rowResources(
  key: string,
  row: {
    portal: string;
    portalCodeHash: string;
    token: string;
    priceFeed: string;
    priceFeedCodeHash: string;
    config: string[];
    sweepGasCeilings: SweepGasCeilings;
  },
): string {
  const config = `[${row.config.map(hclString).join(', ')}]`;
  const ceilings = Object.entries(row.sweepGasCeilings).map(
    ([name, gas]) => `[${intentNumbers[name as IntentName]}, ${hclString(gas!)}]`,
  );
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
    '    contracts.sipaFactory.address,',
    `    [${ceilings.join(', ')}],`,
    '  ]',
    `  after = [externals.portal_${key}, externals.operationExecutor, externals.priceFeed_${key}]`,
    '}',
    '',
    `resource "check" "depositSubsidy_${key}State" {`,
    `  target = contracts.depositSubsidy_${key}`,
    '  owner = var.owner',
    `  PORTAL = externals.portal_${key}.address`,
    `  TOKEN = ${hclString(row.token)}`,
    '  ROLLUP_VERSION = var.rollupVersion',
    '  EXECUTOR = externals.operationExecutor.address',
    '  SIPA_FACTORY = contracts.sipaFactory.address',
    `  PRICE_FEED = externals.priceFeed_${key}.address`,
    '}',
    '',
    `variable "previousDepositConfig_${key}" {`,
    '  type = list(string)',
    '  default = ["0", "0", "0"]',
    '}',
    '',
    `resource "call" "setDepositConfig_${key}" {`,
    '  signer_role = "nameOwner"',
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

function depositConfig(document: BridgeSeedDocument): string[] {
  const d = document.policies.deposits;
  return [d.targetRelayerProfit, d.maxSubsidyPerOperation, d.minCreditedAmount];
}

type StoreOnlyAssumption = { consumer: string; location: string; reference: string; reason: string };
const nameCoreStoreOnly: StoreOnlyAssumption[] = [
  {
    consumer: 'contracts.namePortal',
    location: 'args[0]',
    reference: 'contracts.nameRegistry.address',
    reason: 'NamePortal.sol:34 stores NAME_REGISTRY without a call.',
  },
  {
    consumer: 'contracts.namePortal',
    location: 'args[2]',
    reference: 'contracts.accountFactory.address',
    reason: 'NamePortal.sol:36 stores ACCOUNT_FACTORY without a call.',
  },
  {
    consumer: 'contracts.registrationSIPA',
    location: 'args[0]',
    reference: 'contracts.nameRegistry.address',
    reason: 'RegistrationSIPA.sol:17 stores NAME_REGISTRY without a call.',
  },
  {
    consumer: 'contracts.addPasskeySIPA',
    location: 'args[0]',
    reference: 'contracts.accountFactory.address',
    reason: 'AddPasskeySIPA.sol:47 stores the address without a call.',
  },
  {
    consumer: 'contracts.addPasskeySIPA',
    location: 'args[1]',
    reference: 'contracts.nameRegistry.address',
    reason: 'AddPasskeySIPA.sol:48 stores the address without a call.',
  },
  {
    consumer: 'contracts.addPasskeySIPA',
    location: 'args[2]',
    reference: 'contracts.namePortal.address',
    reason: 'AddPasskeySIPA.sol:49 stores the address without a call.',
  },
  {
    consumer: 'contracts.registrationController',
    location: 'args[0]',
    reference: 'contracts.nameRegistry.address',
    reason: 'RegistrationController.sol:68 stores the address without a call.',
  },
  {
    consumer: 'contracts.registrationController',
    location: 'args[1]',
    reference: 'contracts.sipaFactory.address',
    reason: 'RegistrationController.sol:69 stores the address without a call.',
  },
  {
    consumer: 'contracts.registrationController',
    location: 'args[2]',
    reference: 'contracts.accountFactory.address',
    reason: 'RegistrationController.sol:70 stores the address without a call.',
  },
  {
    consumer: 'contracts.registrationController',
    location: 'args[3]',
    reference: 'contracts.namePortal.address',
    reason: 'RegistrationController.sol:71 stores the address without a call.',
  },
  {
    consumer: 'contracts.resolver',
    location: 'args[0]',
    reference: 'contracts.nameRegistry.address',
    reason: 'Resolver.sol:41 stores the address without a call.',
  },
  {
    consumer: 'contracts.resolver',
    location: 'args[1]',
    reference: 'contracts.sipaFactory.address',
    reason: 'Resolver.sol:42 stores the address without a call.',
  },
  {
    consumer: 'contracts.resolver',
    location: 'args[2]',
    reference: 'contracts.resolverVerifier.address',
    reason: 'Resolver.sol:43 stores the address without a call.',
  },
  {
    consumer: 'contracts.resolverVerifier',
    location: 'libraries.src/pinned/PinnedResolverVerifier.sol:RelationsLib',
    reference: 'contracts.resolverRelations.address',
    reason: 'PinnedResolverVerifier.sol:1970 initializes only numeric values; RelationsLib runs during verification.',
  },
  {
    consumer: 'contracts.resolverVerifier',
    location: 'libraries.src/pinned/PinnedResolverVerifier.sol:ZKTranscriptLib',
    reference: 'contracts.resolverTranscript.address',
    reason:
      'PinnedResolverVerifier.sol:1970 initializes only numeric values; ZKTranscriptLib runs during verification.',
  },
  {
    consumer: 'calls.setRegistrationController',
    location: 'args[0]',
    reference: 'contracts.registrationController.address',
    reason: 'NameRegistry.sol:59 stores registrationController without a call.',
  },
  {
    consumer: 'calls.setResolver',
    location: 'args[0]',
    reference: 'contracts.resolver.address',
    reason: 'NameRegistry.sol:53 stores resolver without a call.',
  },
];

function nameCoreAssumptions(keys: string[]): string {
  const assumptions = [
    ...nameCoreStoreOnly,
    ...keys.map(key => ({
      consumer: `contracts.depositSubsidy_${key}`,
      location: 'args[4]',
      reference: 'contracts.sipaFactory.address',
      reason: 'DepositSubsidy.sol:126 stores SIPA_FACTORY without a call.',
    })),
  ];
  return [
    'execution_assumptions = [',
    ...assumptions.map(
      item =>
        `  { consumer = ${item.consumer}, location = ${hclString(item.location)}, reference = ${item.reference}, reason = ${hclString(item.reason)} },`,
    ),
    ']',
  ].join('\n');
}

// The rows file of a run: the channel's executor and one block for each row whose bridge enables subsidies.
export function nameCoreRows(
  rows: Record<string, TableRow>,
  executor: { address: string; codeHash: string },
  sweepGasCeilings: SweepGasCeilings,
): string {
  const keys = Object.keys(rows)
    .sort()
    .filter(key => rows[key]!.document.deployment.withdrawalSubsidyEnabled);
  if (keys.length === 0) return nameCoreAssumptions([]);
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
  return [nameCoreAssumptions(keys), executorResource(executor), ...blocks].join('\n');
}

// The registry values that a first revision of a name-core ID repoints from. A new name-core ID on existing accounts
// takes over the NameRegistry from the name-core it points at now. That name-core must be on the same accounts and
// its receipt must record those contracts, or adopted accounts must name them as the earlier pipeline's; any other
// value changed outside the deployer.
export function handoverCalls(store: Store, accounts: AccountsReceipt, rpc: string): Json {
  const registry = accounts.contracts.nameRegistry;
  return handoverFrom(
    store,
    accounts,
    cast(rpc, registry, 'registrationController()(address)').toLowerCase(),
    cast(rpc, registry, 'resolver()(address)').toLowerCase(),
  );
}

// The handover calls for the controller and resolver the NameRegistry points at now.
export function handoverFrom(store: Store, accounts: AccountsReceipt, controller: string, resolver: string): Json {
  const zero = `0x${'0'.repeat(40)}`;
  if (controller === zero && resolver === zero) return {};
  const legacy = accounts.adopted?.legacyNameCore;
  if (legacy?.registrationController === controller && legacy.resolver === resolver) {
    console.error(`Taking over the NameRegistry from the earlier pipeline that ${accounts.id} adopted`);
    return { setRegistrationController: controller, setResolver: resolver };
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
  return { setRegistrationController: controller, setResolver: resolver };
}

// prepare_name_core ACCOUNTS_REF FORWARDING_TABLE_REF CHANNEL_REF BUCKET ENVIRONMENT NAME_CORE_ID OUTPUT_DIR
export async function prepareNameCore(args: string[]): Promise<void> {
  const [accountsFile, tableFile, channelFile, bucket, environment, id, directory, ...extra] = args;
  requireValue(
    accountsFile && tableFile && channelFile && bucket && environment && id && directory && extra.length === 0,
    'usage: prepare_name_core ACCOUNTS_REF FORWARDING_TABLE_REF CHANNEL_REF BUCKET ENVIRONMENT NAME_CORE_ID OUTPUT_DIR',
  );
  parseUnitId('nameCore', id);
  const store = s3Store(bucket, environment);
  const seed = readNameCoreSeed(environment, id);
  const resolved = resolveNameCore(
    store,
    environment,
    parseRevisionRef(parseJson(readFileSync(accountsFile), accountsFile), environment, 'accounts').ref,
    parseRevisionRef(parseJson(readFileSync(tableFile), tableFile), environment, 'forwardingTable').ref,
    parseRevisionRef(parseJson(readFileSync(channelFile), channelFile), environment, 'channel').ref,
    seed.seed,
  );
  const { accounts, table } = resolved;
  const owner = nameOwner(environment);
  requireValue(owner.toLowerCase() === accounts.owner.toLowerCase(), 'NAME_OWNER is not the accounts owner');
  requireValue(owner.toLowerCase() === table.owner.toLowerCase(), 'NAME_OWNER is not the forwarding-table owner');
  const current = readCurrent(store, nameCoreUnit, id);
  // The owner is the first registration beneficiary; the fee token's FPC funder is added for the table.
  const initialBeneficiary = current?.record.initialBeneficiary ?? owner;
  requireAnchor(nameCoreUnit, current, { initialBeneficiary } as NameCoreBody, resolved.requires);
  const observed = preflight(accounts, seed.seed, environment);
  const chain = environmentChain(environment);
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  // Registration fees are paid in the fee token; a funder that converts another token would strand them.
  requireLive(
    cast(rpc, resolved.feeTokenFunder, 'inputToken()(address)'),
    seed.seed.feeTokenAddress,
    'fee token FPC funder input',
  );
  const sipaFactoryGeneration = current?.record.sipaFactoryGeneration ?? 0;
  writeFileSync(
    path.join(directory, 'name-core.ethpvars'),
    ethpvars({
      chainId: accounts.l1ChainId,
      owner,
      nameRegistryAddress: accounts.contracts.nameRegistry,
      nameRegistryCodeHash: liveCodeHash(accounts.contracts.nameRegistry, rpc),
      accountFactoryAddress: accounts.contracts.accountFactory,
      accountFactoryCodeHash: liveCodeHash(accounts.contracts.accountFactory, rpc),
      feeTokenAddress: seed.seed.feeTokenAddress,
      feeTokenCodeHash: seed.seed.feeTokenCodeHash,
      aztecRegistryAddress: chain.registryAddress,
      aztecRegistryCodeHash: chain.registryCodeHash,
      sipaFactoryGeneration,
      registrationMin: seed.seed.registrationMin,
      registrationFee: seed.seed.registrationFee,
      initialBeneficiary,
      rollupVersion: table.rollupVersion,
      forwardingTableAddress: table.table,
      feeTokenFunder: resolved.feeTokenFunder,
    }),
    { mode: 0o600 },
  );
  writeFileSync(rowsFile, nameCoreRows(resolved.rows, resolved.channel.executor, seed.seed.sweepGasCeilings));
  // The values the repoint calls left at the last publish; a repoint must start from them.
  let calls = current?.record.calls;
  if (!calls && process.env.ETHERPLAN_WORKSPACE_PLAN_HASH) {
    const expectedHash = process.env.ETHERPLAN_WORKSPACE_PLAN_HASH;
    const { plan, state } = await workspaceUnitState('name-core', `${environment}__${id}`, expectedHash);
    const completed = completedWorkspaceContracts(plan, state, 'name-core', `${environment}__${id}`, expectedHash);
    const controller = cast(rpc, accounts.contracts.nameRegistry, 'registrationController()(address)').toLowerCase();
    const resolver = cast(rpc, accounts.contracts.nameRegistry, 'resolver()(address)').toLowerCase();
    requireValue(
      controller === completed.registrationController?.toLowerCase() && resolver === completed.resolver?.toLowerCase(),
      'NameRegistry differs from the completed workspace plan',
    );
    calls = { setRegistrationController: controller, setResolver: resolver };
  }
  writeJson(path.join(directory, 'name-core-calls.json'), calls ?? handoverCalls(store, accounts, rpc));
  writeJson(path.join(directory, 'name-core-selection.json'), {
    accounts: resolved.accountsRef,
    forwardingTable: resolved.tableRef,
    channel: resolved.channelRef,
    requires: resolved.requires,
    owner,
    initialBeneficiary,
    feeTokenFunder: resolved.feeTokenFunder,
    seed: seed.seed,
    seedSha256: seed.sha256,
    rowsSha256: sha256(readFileSync(rowsFile)),
    resolverPin: resolverPins(),
    sipaFactoryGeneration,
    sourceCommit: cleanCommit(),
    previous: current?.ref ?? null,
    observed,
  });
  console.log(
    JSON.stringify(
      {
        workspace: `${environment}__${id}`,
        accounts: resolved.accountsRef,
        forwardingTable: resolved.tableRef,
        channel: resolved.channelRef,
      },
      null,
      2,
    ),
  );
}

const depositSubsidyAbi = parseAbi([
  'function $depositConfig() view returns (uint256, uint256, uint256)',
  'function $sweepGasCeilings(uint8 intent) view returns (uint256)',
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
  requireValue(
    existsSync(rowsFile) && sha256(readFileSync(rowsFile)) === selection.rowsSha256,
    'the generated rows changed since preparation',
  );
  const resolved = resolveNameCore(
    store,
    environment,
    parseRevisionRef(selection.accounts, environment, 'accounts').ref,
    parseRevisionRef(selection.forwardingTable, environment, 'forwardingTable').ref,
    parseRevisionRef(selection.channel, environment, 'channel').ref,
    seed.seed,
  );
  const { accounts, table } = resolved;
  const current = readCurrent(store, nameCoreUnit, id);
  const expected =
    selection.previous === null ? null : parseRevisionRef(selection.previous, environment, 'nameCore').ref;
  requireValue(sameRef(current?.ref, expected), 'name-core current receipt changed since preparation');
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const release = releaseAddresses('name-core', `${environment}__${id}`, rpc);
  requireValue(release.chainId === accounts.l1ChainId, 'name-core state is on another chain than its accounts');
  const registry = accounts.contracts.nameRegistry;
  const controller = contractAddress(release, 'registrationController');
  const contracts: Required<Omit<NameCoreContracts, (typeof removedImplementations)[number]>> = {
    sipaFactory: contractAddress(release, 'sipaFactory'),
    depositSIPA: contractAddress(release, 'depositSIPA'),
    registrationSIPA: contractAddress(release, 'registrationSIPA'),
    addPasskeySIPA: contractAddress(release, 'addPasskeySIPA'),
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
  linked(cast(rpc, registry, 'registrationController()(address)'), controller, 'NameRegistry controller');
  linked(cast(rpc, registry, 'resolver()(address)'), contracts.resolver, 'NameRegistry resolver');
  linked(cast(rpc, controller, 'NAME_PORTAL()(address)'), contracts.namePortal, 'NamePortal');
  linked(
    cast(rpc, contracts.namePortal, 'ACCOUNT_FACTORY()(address)'),
    resolved.accounts.contracts.accountFactory,
    'NamePortal account factory',
  );
  linked(cast(rpc, controller, 'SIPA_FACTORY()(address)'), contracts.sipaFactory, 'controller factory');
  linked(
    cast(rpc, contracts.addPasskeySIPA, 'ENTRY_POINT()(address)'),
    contracts.entryPoint,
    'AddPasskeySIPA EntryPoint',
  );
  linked(
    cast(rpc, contracts.addPasskeySIPA, 'ACCOUNT_FACTORY()(address)'),
    resolved.accounts.contracts.accountFactory,
    'AddPasskeySIPA account factory',
  );
  linked(cast(rpc, contracts.addPasskeySIPA, 'NAME_REGISTRY()(address)'), registry, 'AddPasskeySIPA registry');
  linked(
    cast(rpc, contracts.addPasskeySIPA, 'NAME_PORTAL()(address)'),
    contracts.namePortal,
    'AddPasskeySIPA NamePortal',
  );
  linked(cast(rpc, controller, 'FEE_TOKEN()(address)'), seed.seed.feeTokenAddress, 'controller fee token');
  for (const name of implementations)
    linked(
      cast(rpc, contracts.sipaFactory, 'implementationFor(uint8)(address)', [String(implementationIntents[name])]),
      contracts[name],
      `intent ${implementationIntents[name]} blessing`,
    );
  linked(cast(rpc, contracts.resolver, 'NAME_REGISTRY()(address)'), registry, 'Resolver registry');
  linked(cast(rpc, contracts.resolver, 'SIPA_FACTORY()(address)'), contracts.sipaFactory, 'Resolver factory');
  linked(cast(rpc, contracts.resolver, 'VERIFIER()(address)'), contracts.resolverVerifier, 'Resolver verifier');
  linked(
    cast(rpc, contracts.sipaFactory, 'approvedTable(address)(bool)', [table.table]),
    'true',
    'forwarding-table approval',
  );
  linked(
    cast(rpc, controller, 'isBeneficiary(address)(bool)', [resolved.feeTokenFunder]),
    'true',
    'fee token FPC funder registration beneficiary',
  );
  const client = createPublicClient({ transport: http(rpc) });
  const depositSubsidies: Record<string, string> = {};
  const subsidyCalls: Json = {};
  for (const [key, row] of Object.entries(resolved.rows)) {
    if (!row.document.deployment.withdrawalSubsidyEnabled) continue;
    const subsidy = contractAddress(release, `depositSubsidy_${key}`).toLowerCase();
    linked(cast(rpc, subsidy, 'PORTAL()(address)'), row.portal, `row ${key} deposit subsidy Portal`);
    linked(cast(rpc, subsidy, 'SIPA_FACTORY()(address)'), contracts.sipaFactory, `row ${key} deposit subsidy factory`);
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
    for (const [name, gas] of Object.entries(seed.seed.sweepGasCeilings)) {
      const ceiling = await client.readContract({
        address: subsidy as Address,
        abi: depositSubsidyAbi,
        functionName: '$sweepGasCeilings',
        args: [intentNumbers[name as IntentName]],
      });
      requireValue(ceiling.toString() === gas, `row ${key} ${name} sweep gas ceiling differs from the name-core seed`);
      subsidyCalls[`setSweepGasCeiling_${key}_${name}`] = gas;
    }
  }
  const calls: Json = {
    ...subsidyCalls,
    setRegistrationController: controller.toLowerCase(),
    setResolver: contracts.resolver.toLowerCase(),
    blessDepositSIPA: contracts.depositSIPA.toLowerCase(),
    blessRegistrationSIPA: contracts.registrationSIPA.toLowerCase(),
    blessAddPasskeySIPA: contracts.addPasskeySIPA.toLowerCase(),
  };
  const previous = current?.record;
  const sipaFactoryGeneration = parseGeneration(selection.sipaFactoryGeneration, 'SIPAFactory generation');
  // A new implementation retires the one it replaces, and a removed implementation is retired. The factory keeps
  // blessing it, so its SIPAs still sweep. A first implementation for an intent replaces nothing.
  const retirable = [...implementations, ...removedImplementations];
  const now = (name: (typeof retirable)[number]): string | undefined =>
    (removedImplementations as readonly string[]).includes(name)
      ? undefined
      : contracts[name as keyof typeof contracts];
  const moved =
    previous &&
    retirable.some(name => {
      const earlier = previous.contracts[name];
      return earlier !== undefined && earlier.toLowerCase() !== now(name)?.toLowerCase();
    });
  const retired = [
    ...((previous?.retired as Json[] | undefined) ?? []),
    ...(moved
      ? [
          {
            revision: current!.ref,
            ...Object.fromEntries(
              retirable
                .filter(name => previous.contracts[name] !== undefined)
                .map(name => [name, previous.contracts[name]]),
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
  const receipt = {
    stage: 'deployed',
    requires: resolved.requires,
    sourceCommit,
    owner: stringField(selection.owner, 'owner', address),
    initialBeneficiary: stringField(selection.initialBeneficiary, 'initial beneficiary', address),
    forwardingTable: table.table,
    feeTokenFunder: resolved.feeTokenFunder,
    depositSubsidies,
    seed: seed.seed,
    seedSha256: seed.sha256,
    resolverPin: resolverPins(),
    sipaFactoryGeneration,
    contracts,
    calls,
    retired,
    replaced: replacedContracts(
      previous?.contracts,
      Object.fromEntries(
        Object.entries(contracts).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      ),
    ),
    plans,
    observed: record(selection.observed, 'preflight observations'),
  };
  const { ref, record: published } = publishRevision(store, nameCoreUnit, id, receipt, { expected });
  writeJson(path.join(directory, 'name-core-output.json'), published);
  console.log(JSON.stringify(ref, null, 2));
}

// The forwarding table a name-core revision serves: the exact revision it recorded.
export function nameCoreTable(store: Store, nameCore: NameCoreReceipt): ForwardingTableReceipt {
  return readForwardingTable(store, nameCore.requires.forwardingTable!.ref);
}

// The accounts a name-core revision is bound to, which must still have the identity it recorded.
export function nameCoreAccounts(store: Store, nameCore: NameCoreReceipt): AccountsReceipt {
  return readRequired(store, accountsUnit, nameCore.requires, 'accounts');
}

// The name-core seed a revision recorded.
export function nameCoreSeed(nameCore: NameCoreReceipt): NameCoreSeed {
  return parseNameCoreSeedDocument({ deployment: nameCore.seed }, { recorded: true });
}
