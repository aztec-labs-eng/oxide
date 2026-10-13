import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { TxExecutionResult, TxHash, TxStatus } from '@aztec-labs/stdlib/tx';

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Address, createPublicClient, http, keccak256, parseAbi, stringToHex } from 'viem';
import { namehash } from 'viem/ens';

import {
  type BridgeReceipt,
  type DeploymentProof,
  bridgeUnit,
  readBridge,
  requireBridgeFactory,
} from '../bridge/bridge_receipt.js';
import { expectedL2Token, verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { type BridgeSeed, environmentToken, parseSeed } from '../bridge/parse_bridge_seed.js';
import { predictPortalAddress } from '../bridge/prepare_bridge_inputs.js';
import { type BridgeFactoryRecord, bridgeFactoryUnit } from '../bridge_factory/bridge_factory_receipt.js';
import { type ChannelReceipt, channelUnit } from '../channel/channel_record.js';
import { deploymentAztecNode } from '../lib/aztec_node.js';
import {
  address,
  bytes32,
  cleanCommit,
  output,
  parseJson,
  record,
  requireValue,
  root,
  run,
  stringField,
} from '../lib/commands.js';
import { type ChainIdentity, deployEnvironment, environmentChain, requireSameL2 } from '../lib/environment.js';
import { registryL2 } from '../lib/l2.js';
import { type CatalogRef } from '../lib/s3_catalog_store.js';
import { parseUnitId } from '../lib/unit_id.js';
import {
  type Candidate,
  type Current,
  type Requires,
  type Store,
  type UnitSpec,
  dependency,
  parseRevisionRef,
  planRevision,
  publishRevision,
  readCurrent,
  readRecord,
  readRequired,
  requireCurrentRevision,
  requireSatisfied,
  s3Store,
  sameIdentity,
  sameRef,
} from '../lib/unit_record.js';
import { type AccountsReceipt, accountsUnit } from '../names/accounts.js';
import { type NameCoreReceipt, nameCoreUnit } from '../names/name_core.js';
import { type OperatorReceipt, operatorGatewayUrl, operatorUnit } from '../resolver/operator.js';
import { type FleetReceipt, fleetUnit } from '../tee/fleet_record.js';
import { type HostRelease, parseHostRelease } from '../tee/host_release.js';
import { type ServingRelayer, servingRelayer } from './serving_relayer.js';

type Json = Record<string, unknown>;

// A bridge deployment may carry a channel; an app deployment always does. An entry has a channel when it carries
// `withdrawalProtocol: 'l1-operation'`.
export const deploymentTypes = ['oxide-bridge', 'oxide-app'] as const;
export type DeploymentType = (typeof deploymentTypes)[number];

const zeroAddress = `0x${'0'.repeat(40)}`;
// keccak256 of the all-zero PCR0 that Nitro reports in debug mode.
const debugPcr0Hash = '0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293';
// The warning an app entry carries while its funded-deposit smoke step has not run, because no relayer served it.
export const skippedDepositWarning = 'funded-deposit-smoke-skipped';

export type BridgeEntry = {
  deploymentId: string;
  bridgeId: string;
  deploymentType: DeploymentType;
  warnings: string[];
  gitSha: string;
  deployedAt: string;
  deployedAtBlock: string;
  updatedAt: string;
  chainId: string;
  token: string;
  underlying: string;
  portal: string;
  teeRegistry: string;
  portalFactory: string;
  l2Token: string;
  rollupVersion: string;
  certManager: string;
  nitroValidator: string;
  fpcFunder: string;
  fpcBeneficiary: string;
  fpcBeneficiarySalt: string;
  proverSubsidy: string;
  withdrawalSubsidy: string;
  plainWithdrawalExecutor: string;
  firstProverProofSubmitter: string;
  frozenNotesRefundVerifier: string;
  frozenDepositRefundVerifier: string;
  unprocessedDepositRefundVerifier: string;
  frozenNotesRefundVkSha256: string;
  frozenDepositRefundVkSha256: string;
  unprocessedDepositRefundVkSha256: string;
  pcr0: string;
  enclaveUrl: string;
};

export type ChannelEntry = BridgeEntry & {
  operationExecutor: string;
  l2Broadcaster: string;
  withdrawalProtocol: 'l1-operation';
};

export type AppEntry = ChannelEntry & {
  nameRegistry: string;
  accountMetadataRegistry: string;
  registrationController: string;
  namePortal: string;
  sipaFactory: string;
  sipaRecoveryProtocol: 'account';
  depositSIPAImplementation: string;
  registrationSIPAImplementation: string;
  updateMetadataSIPAImplementation: string;
  depositSubsidy?: string;
  sipaResolver: string;
  resolverProofVerifier: string;
  zkTranscriptLib: string;
  accountFactory: string;
  entryPoint: string;
  paymaster: string;
  resolverGatewayUrl: string;
  resolverOperator: string;
  ensDomain: string;
  ensNode: string;
  accountServiceUrl: string;
};

export type Entry = BridgeEntry | ChannelEntry | AppEntry;

export function hasChannel(entry: Entry): entry is ChannelEntry {
  return (entry as Partial<ChannelEntry>).withdrawalProtocol === 'l1-operation';
}

export function isApp(entry: Entry): entry is AppEntry {
  return entry.deploymentType === 'oxide-app';
}

export type ComposeRequest = {
  deploymentId: string;
  deploymentType: DeploymentType;
  bridge: CatalogRef;
  fleet: CatalogRef;
  channel?: CatalogRef;
  accounts?: CatalogRef;
  nameCore?: CatalogRef;
  operator?: CatalogRef;
};

export type Records = {
  request: ComposeRequest;
  environment: string;
  bridge: BridgeReceipt;
  bridgeFactory: BridgeFactoryRecord;
  chain: ChainIdentity;
  seed: BridgeSeed;
  fleetId: string;
  fleet: FleetReceipt;
  host: HostRelease;
  channel?: ChannelReceipt;
  accounts?: AccountsReceipt;
  nameCore?: NameCoreReceipt;
  operator?: OperatorReceipt;
};

function equalHex(actual: unknown, expected: unknown): boolean {
  return String(actual).toLowerCase() === String(expected).toLowerCase();
}

// A bridge is composed from bridge + fleet, with an optional channel; an app deployment from all six units.
export function parseRequest(deploymentId: string, type: string, refs: unknown[], environment: string): ComposeRequest {
  parseUnitId('entry', deploymentId, 'deployment ID');
  requireValue((deploymentTypes as readonly string[]).includes(type), `unknown deployment type: ${type}`);
  const deploymentType = type as DeploymentType;
  if (deploymentType === 'oxide-app') {
    requireValue(refs.length === 6, 'oxide-app takes exactly 6 receipt references');
  } else {
    requireValue(refs.length === 2 || refs.length === 3, 'oxide-bridge takes 2 or 3 receipt references');
  }
  const kinds = ['bridge', 'fleet', 'channel', 'accounts', 'nameCore', 'operator'] as const;
  const units = refs.map((ref, index) => parseRevisionRef(ref, environment, kinds[index]!));
  const ids = [deploymentId, ...units.map(unit => unit.id)];
  requireValue(new Set(ids).size === ids.length, 'unit IDs must be distinct across kinds');
  const [bridge, fleet, channel, accounts, nameCore, operator] = units;
  return {
    deploymentId,
    deploymentType,
    bridge: bridge!.ref,
    fleet: fleet!.ref,
    ...(channel === undefined ? {} : { channel: channel.ref }),
    ...(accounts === undefined ? {} : { accounts: accounts.ref, nameCore: nameCore!.ref, operator: operator!.ref }),
  };
}

// Checks 1 to 6, 10 to 13 and 16 to 18: everything that reads only catalog records. Each record's parser checks
// that it is on the environment's chain.
export function resolveRecords(request: ComposeRequest, store: Store): Records {
  const environment = store.environment;
  const bridge = readBridge(store, request.bridge);
  const chain = environmentChain(environment);
  const seed = parseSeed(store.fetch(bridge.seed));
  requireCurrentRevision(
    store,
    bridgeUnit,
    bridge.id,
    request.bridge,
    "bridge reference is not the bridge's current revision",
  );

  // The bridge's Portal and token are bound to its bridge factory's TeeRegistry and PortalFactory.
  const bridgeFactory = readRequired(store, bridgeFactoryUnit, bridge.requires, 'bridgeFactory');
  requireBridgeFactory(bridge, bridgeFactory);

  const fleet = readRecord(store, fleetUnit, request.fleet);
  const fleetId = fleet.id;
  if (fleet.requires.bridgeFactory) {
    // The fleet depends on the bridge factory by identity, as the bridge does: any revision of the factory serves.
    requireValue(
      sameIdentity(fleet.requires.bridgeFactory, bridge.requires.bridgeFactory),
      'fleet serves another bridge factory than the bridge',
    );
  } else {
    // A fleet of releases imported from the public TEE registry is fixed to the TeeRegistry of its releases. It can
    // serve this bridge only when that TeeRegistry is the bridge factory's.
    const registry = fleet.teeRegistry;
    requireValue(
      registry && registry.l1ChainId === bridgeFactory.l1ChainId && equalHex(registry.address, bridgeFactory.teeRegistry),
      'fleet registers enclaves on another TeeRegistry than the bridge factory',
    );
  }
  requireCurrentRevision(
    store,
    fleetUnit,
    fleetId,
    request.fleet,
    "fleet reference is not the fleet's current revision",
  );
  const host = parseHostRelease(store.fetch(fleet.host), environment);
  // The TeeRegistry accepts only enclaves with the bridge factory's PCR0.
  requireValue(
    equalHex(host.measurements.PCR0, bridgeFactory.pcr0),
    'fleet host release PCR0 differs from the bridge factory PCR0',
  );
  const services = fleet.outputs.services;
  stringField(services.router_url, 'fleet router URL', /^https:\/\/[^/@]+$/);
  for (const name of ['registrar', 'router'] as const) {
    const image = record(store.fetch(fleet.services[name]), `${name} record`);
    requireValue(
      image.service === name && image.image === services[`${name}_image`],
      `${name} record differs from the image the fleet applied`,
    );
  }
  const records: Records = { request, environment, bridge, bridgeFactory, chain, seed, fleetId, fleet, host };
  if (!request.channel) return records;

  // A channel serves one L2 and has one revision per ID; it must be the bridge's L2. Its parser already requires
  // the environment's L1 chain.
  const channel = readRecord(store, channelUnit, request.channel);
  requireSameL2(channel, bridge, 'channel is on another L2 than the bridge');
  Object.assign(records, { channel });
  if (!request.accounts || !request.nameCore || !request.operator) return records;

  const accounts = readRecord(store, accountsUnit, request.accounts);
  const nameCore = readRecord(store, nameCoreUnit, request.nameCore);
  const operator = readRecord(store, operatorUnit, request.operator);
  requireCurrentRevision(store, accountsUnit, accounts.id, request.accounts, "accounts reference is not the accounts' current revision");
  requireCurrentRevision(store, nameCoreUnit, nameCore.id, request.nameCore, "name-core reference is not the name-core's current revision");
  requireCurrentRevision(store, operatorUnit, operator.id, request.operator, "operator reference is not the operator's current revision");
  // name-core is bound to its accounts and serves this bridge; any revision of either serves it.
  requireSatisfied(nameCore.requires.accounts, request.accounts, accounts, 'name-core is bound to other accounts');
  requireSatisfied(nameCore.requires.bridge, request.bridge, bridge, 'name-core serves another bridge');
  requireValue(equalHex(nameCore.portal, bridge.portal), 'name-core SIPAs serve another Portal');
  // The operator configured its watcher from this exact name-core revision.
  requireSatisfied(operator.requires.nameCore, request.nameCore, nameCore, 'operator serves another name-core revision');
  requireSatisfied(operator.requires.accounts, request.accounts, accounts, 'operator entry lives in other accounts');
  requireValue(sameIdentity(operator.requires.channel, channel), 'operator watches another channel than the entry');
  requireValue(equalHex(operator.entry.oxidePortal, bridge.portal), 'operator entry points at another Portal');
  return Object.assign(records, { accounts, nameCore, operator });
}

export type LiveState = { warnings: string[] };

export type EntryMeta = { gitSha: string; deployedAt: string; updatedAt: string };

// Parses the records into the type's full list of flat fields.
export function buildEntry(records: Records, live: LiveState, meta: EntryMeta): Entry {
  const { bridge, bridgeFactory, seed, fleet, host } = records;
  const services = record(record(fleet.outputs, 'fleet outputs').services, 'fleet service outputs');
  const bridgeEntry: BridgeEntry = {
    deploymentId: records.request.deploymentId,
    bridgeId: bridge.id,
    deploymentType: records.request.deploymentType,
    warnings: [...live.warnings].sort(),
    gitSha: meta.gitSha,
    deployedAt: meta.deployedAt,
    deployedAtBlock: bridge.portalDeployment.blockNumber,
    updatedAt: meta.updatedAt,
    chainId: String(bridge.l1ChainId),
    // The environment's token (DAI for a Sky bridge); `underlying` names the Portal's own asset.
    token: environmentToken(seed),
    underlying: seed.underlyingAddress,
    portal: bridge.portal,
    teeRegistry: bridgeFactory.teeRegistry,
    portalFactory: bridgeFactory.portalFactory,
    l2Token: bridge.token,
    rollupVersion: bridge.rollupVersion,
    certManager: bridgeFactory.certManager,
    nitroValidator: bridgeFactory.nitroValidator,
    fpcFunder: bridge.fpcFunder,
    fpcBeneficiary: bridge.claimFpc.beneficiary,
    fpcBeneficiarySalt: bridge.claimFpc.salt,
    proverSubsidy: bridge.proverSubsidy,
    withdrawalSubsidy: bridge.withdrawalSubsidy ?? zeroAddress,
    plainWithdrawalExecutor: bridge.plainWithdrawalExecutor,
    firstProverProofSubmitter: bridge.firstProverProofSubmitter,
    frozenNotesRefundVerifier: bridge.frozenNotesRefundVerifier,
    frozenDepositRefundVerifier: bridge.frozenDepositRefundVerifier,
    unprocessedDepositRefundVerifier: bridge.unprocessedDepositRefundVerifier,
    frozenNotesRefundVkSha256: bridge.frozenNotesRefundVkSha256,
    frozenDepositRefundVkSha256: bridge.frozenDepositRefundVkSha256,
    unprocessedDepositRefundVkSha256: bridge.unprocessedDepositRefundVkSha256,
    pcr0: host.measurements.PCR0.toLowerCase(),
    // The relayer reads this URL from the public entry.
    enclaveUrl: new URL('/rpc', stringField(services.router_url, 'fleet router URL')).href,
  };
  if (!records.channel) return bridgeEntry;
  const channelEntry: ChannelEntry = {
    ...bridgeEntry,
    operationExecutor: records.channel.executor.address,
    l2Broadcaster: records.channel.broadcaster.address,
    withdrawalProtocol: 'l1-operation',
  };
  if (!records.accounts || !records.nameCore || !records.operator) return channelEntry;
  const { accounts, nameCore, operator } = records;
  const publicUrl = stringField(record(operator.runtime, 'operator runtime').public_url, 'resolver public URL', /^https:\/\/[^@]+$/);
  return {
    ...channelEntry,
    nameRegistry: accounts.contracts.nameRegistry,
    accountMetadataRegistry: accounts.contracts.accountMetadataRegistry,
    registrationController: nameCore.contracts.registrationController,
    namePortal: nameCore.contracts.namePortal,
    sipaFactory: nameCore.contracts.sipaFactory,
    sipaRecoveryProtocol: 'account',
    depositSIPAImplementation: nameCore.contracts.depositSIPA,
    registrationSIPAImplementation: nameCore.contracts.registrationSIPA,
    updateMetadataSIPAImplementation: nameCore.contracts.updateMetadataSIPA,
    ...(nameCore.contracts.depositSubsidy ? { depositSubsidy: nameCore.contracts.depositSubsidy } : {}),
    sipaResolver: nameCore.contracts.resolver,
    resolverProofVerifier: nameCore.contracts.resolverVerifier,
    zkTranscriptLib: nameCore.contracts.resolverTranscript,
    accountFactory: accounts.contracts.accountFactory,
    entryPoint: nameCore.contracts.entryPoint,
    paymaster: zeroAddress,
    resolverGatewayUrl: operatorGatewayUrl(publicUrl),
    resolverOperator: operator.operator,
    ensDomain: '',
    ensNode: '',
    accountServiceUrl: '',
  };
}

// The fields the composer relies on; the rest of a stored entry is compared as written.
function parseStoredEntry(value: unknown, id: string): Entry {
  const entry = record(value, 'entry');
  requireValue(
    (deploymentTypes as readonly unknown[]).includes(entry.deploymentType) &&
      entry.deploymentId === id &&
      typeof entry.bridgeId === 'string' &&
      typeof entry.deployedAt === 'string' &&
      Array.isArray(entry.warnings),
    'entry is not a composed deployment entry',
  );
  stringField(entry.portal, 'entry Portal', address);
  return entry as Entry;
}

type EntryBody = Json & { entry: Entry; smoke?: Json };

// The record wraps the flat public entry as `entry`, so the optional publisher adds only a label and no catalog
// path reaches the public files. A deployment ID stays on the bridge it was first composed with.
export const entryUnit: UnitSpec<EntryBody> = {
  kind: 'entry',
  stages: ['composed'],
  anchoredBy: ['bridge'],
  fixed: () => ({}),
  // Provenance and timestamps alone publish nothing.
  facts: ({ entry: { gitSha: _gitSha, deployedAt: _deployedAt, updatedAt: _updatedAt, ...facts } }) => facts,
  parseBody: (r, { id }) => ({ ...r, entry: parseStoredEntry(r.entry, id) }),
};

// What the entry pins: the exact revision of every unit it composes.
function entryRequires(records: Records): Requires {
  const { request } = records;
  return {
    bridge: dependency('exact', request.bridge, records.bridge),
    fleet: dependency('exact', request.fleet, records.fleet),
    ...(request.channel && records.channel ? { channel: dependency('exact', request.channel, records.channel) } : {}),
    ...(request.accounts && records.accounts && request.nameCore && records.nameCore && request.operator && records.operator
      ? {
          accounts: dependency('exact', request.accounts, records.accounts),
          nameCore: dependency('exact', request.nameCore, records.nameCore),
          operator: dependency('exact', request.operator, records.operator),
        }
      : {}),
  };
}

export type EntryPlan = { current?: Current<EntryBody>; candidate: Candidate<EntryBody>; changed: boolean };

// What an entry has committed to: a channel brings it into the environment's relayer list, and the app units
// give it names and SIPA addresses. Neither can be taken back.
function level(entry: Entry): number {
  return isApp(entry) ? 2 : hasChannel(entry) ? 1 : 0;
}

// Plans the entry's next revision. It is published only when a field other than provenance changes or a pinned
// revision moves.
export function planEntry(store: Store, records: Records, entry: Entry, smoke?: Json): EntryPlan {
  const id = records.request.deploymentId;
  const current = readCurrent(store, entryUnit, id);
  const requires = entryRequires(records);
  if (current) {
    const stored = current.record.entry;
    requireValue(
      level(entry) >= level(stored),
      `${describe(entry)} would drop what ${describe(stored)} committed to; a channel, names and SIPA addresses cannot be withdrawn`,
    );
    // A channel ID is fixed to one L2 and contract pair; the entry's users broadcast on it, so it cannot change.
    const storedChannel = current.record.requires.channel;
    requireValue(
      !storedChannel || sameIdentity(storedChannel, requires.channel),
      `channel is fixed for ${id}; a new channel needs a new deployment ID`,
    );
  } else {
    requireValue(
      !entry.warnings.includes('portal-frozen'),
      'the Portal is frozen; a new deployment that can only refund is not published',
    );
  }
  const candidate: Candidate<EntryBody> = {
    stage: 'composed',
    requires,
    entry,
    ...(smoke ? { smoke } : {}),
  };
  const { value } = planRevision(store, entryUnit, id, candidate, entryOptions(current));
  return { current, candidate, changed: value !== undefined };
}

function describe(entry: Entry): string {
  return isApp(entry) ? 'an app deployment' : hasChannel(entry) ? 'a bridge with a channel' : 'a bridge';
}

// The first revision's deployment time stays; the current entry must be the one the plan read.
function entryOptions(current: Current<EntryBody> | undefined) {
  return {
    expected: current?.ref ?? null,
    // A revision without a new smoke keeps the evidence of the last one.
    carry: (stored: Current<EntryBody>, next: Candidate<EntryBody>) => ({
      ...next,
      entry: { ...next.entry, deployedAt: stored.record.entry.deployedAt },
      ...(next.smoke || !stored.record.smoke ? {} : { smoke: stored.record.smoke }),
    }),
  };
}

export function publishEntry(store: Store, plan: EntryPlan) {
  return publishRevision(
    store,
    entryUnit,
    plan.candidate.entry.deploymentId,
    plan.candidate,
    entryOptions(plan.current),
  );
}

function cast(rpc: string, args: string[]): string {
  return run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
}

function call(rpc: string, contract: string, signature: string, args: string[] = []): string {
  return cast(rpc, ['call', contract, signature, ...args]);
}

function requireEqual(actual: string, expected: unknown, name: string): void {
  requireValue(equalHex(actual, expected), `${name} differs: ${actual} is not ${String(expected)}`);
}

function terraformOutputs(values: Json): Json {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
}

// The first token of a `cast call` result: cast appends a scientific form to large numbers.
function value(output: string): string {
  return output.split(' ')[0]!;
}

// Checks 7 to 9, the periphery and the bridge warnings.
async function liveBridge(
  records: Records,
  rpc: string,
  node: ReturnType<typeof deploymentAztecNode>,
  warnings: string[],
): Promise<void> {
  const { bridge, bridgeFactory, chain, seed, host, fleet } = records;
  requireValue(cast(rpc, ['chain-id']) === String(bridge.l1ChainId), 'L1 RPC chain differs from bridge receipt');
  requireEqual(cast(rpc, ['block', '0', '--field', 'hash']), bridge.l1GenesisHash, 'L1 genesis');
  const portal = bridge.portal;
  // The bridge's L2 is the rollup the Registry knows for its version.
  const l2 = registryL2(chain.registryAddress, bridge.rollupVersion, rpc);
  requireEqual(l2.rollup, bridge.rollup, 'Registry rollup for the bridge rollup version');
  // The bridge factory's contracts run the code it recorded.
  const { teeRegistry, portalFactory } = bridgeFactory;
  requireEqual(cast(rpc, ['codehash', teeRegistry]), bridgeFactory.teeRegistryDeployment.codeHash, 'TeeRegistry code hash');
  requireEqual(
    cast(rpc, ['codehash', portalFactory]),
    bridgeFactory.portalFactoryDeployment.codeHash,
    'PortalFactory code hash',
  );
  // The PortalFactory creates the Portal at the address it predicts for the underlying token and the caps, so code
  // at that address is the Portal of this factory.
  requireEqual(predictPortalAddress(portalFactory, seed.underlyingAddress, seed, rpc), portal, 'predicted Portal');
  requireEqual(cast(rpc, ['codehash', portal]), bridge.portalDeployment.codeHash, 'Portal code hash');
  for (const [signature, expected, name] of [
    ['TEE_REGISTRY()(address)', teeRegistry, 'Portal TeeRegistry'],
    ['L2_TOKEN()(bytes32)', bridge.token, 'Portal L2 token'],
    ['UNDERLYING()(address)', seed.underlyingAddress, 'Portal underlying'],
    ['REGISTRY()(address)', chain.registryAddress, 'Portal Registry'],
    ['ROLLUP()(address)', l2.rollup, 'Portal Rollup'],
    ['INBOX()(address)', l2.inbox, 'Portal Inbox'],
    ['OUTBOX()(address)', l2.outbox, 'Portal Outbox'],
    ['ROLLUP_VERSION()(uint256)', bridge.rollupVersion, 'Portal rollup version'],
    ['FROZEN_NOTES_REFUND_VERIFIER()(address)', bridge.frozenNotesRefundVerifier, 'frozen-notes verifier'],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER()(address)', bridge.frozenDepositRefundVerifier, 'frozen-deposit verifier'],
    [
      'UNPROCESSED_DEPOSIT_REFUND_VERIFIER()(address)',
      bridge.unprocessedDepositRefundVerifier,
      'unprocessed-deposit verifier',
    ],
    ['TX_AMOUNT_CAP()(uint128)', bridge.txAmountCap, 'Portal transaction amount cap'],
    ['RATE()(uint256)', seed.rate, 'Portal rate'],
    ['GLOBAL_LIMIT()(uint256)', seed.globalLimit, 'Portal global limit'],
  ] as [string, unknown, string][])
    requireEqual(value(call(rpc, portal, signature)), expected, name);
  // The periphery this bridge revision names runs the code it recorded and points at this Portal.
  const periphery = bridge.peripheryDeployment;
  for (const [name, contract, proof, getter, expected] of [
    [
      'PlainWithdrawalExecutor',
      bridge.plainWithdrawalExecutor,
      periphery.plainWithdrawalExecutor,
      'PORTAL()(address)',
      portal,
    ],
    ['ProverSubsidy', bridge.proverSubsidy, periphery.proverSubsidy, 'PORTAL()(address)', portal],
    ...(bridge.withdrawalSubsidy === null
      ? []
      : [
          [
            'WithdrawalSubsidy',
            bridge.withdrawalSubsidy,
            periphery.withdrawalSubsidy,
            'EXECUTOR()(address)',
            bridge.plainWithdrawalExecutor,
          ],
        ]),
  ] as [string, string, DeploymentProof, string, string][]) {
    requireEqual(cast(rpc, ['codehash', contract]), proof.codeHash, `${name} code hash`);
    requireEqual(call(rpc, contract, getter), expected, `${name} ${getter.slice(0, getter.indexOf('('))}`);
  }
  await verifyCheckpointedL2Token(node, expectedL2Token(bridge));

  // The TeeRegistry accepts only the enclaves that the fleet runs, and they are not in debug mode.
  const pcr0Hash = run('cast', ['keccak', `0x${host.measurements.PCR0}`]).stdout.trim();
  requireValue(bytes32.test(pcr0Hash) && !equalHex(pcr0Hash, debugPcr0Hash), 'host PCR0 is the debug PCR0');
  requireEqual(pcr0Hash, bridgeFactory.pcr0Hash, 'bridge factory PCR0 hash');
  requireEqual(call(rpc, teeRegistry, 'PCR0_HASH()(bytes32)'), pcr0Hash, 'TeeRegistry PCR0 hash');

  const directory = mkdtempSync(path.join(os.tmpdir(), 'oxide-compose-fleet-'));
  try {
    const outputs = record(fleet.outputs, 'fleet outputs');
    for (const stage of ['services', 'releases'] as const) {
      writeFileSync(
        path.join(directory, `${stage}-outputs.json`),
        JSON.stringify(terraformOutputs(record(outputs[stage], `fleet ${stage} outputs`))),
      );
    }
    run('bash', [path.join(root, 'deployer/bash/tee/verify_tee_fleet.sh'), records.fleetId, directory], {
      inherit: true,
    });
    const readiness = record(
      parseJson(readFileSync(path.join(directory, 'readiness.json')), 'fleet readiness'),
      'fleet readiness',
    );
    requireValue(
      readiness.ready === true && readiness.hostReleaseId === host.hostReleaseId,
      'no READY host from this host release',
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  if (call(rpc, portal, '$frozen()(bool)') === 'true') warnings.push('portal-frozen');
  const canonical = call(rpc, chain.registryAddress, 'getCanonicalRollup()(address)');
  if (!equalHex(canonical, bridge.rollup)) warnings.push('rollup-not-canonical');
}

// Checks 14 and 15: the channel's contracts are the ones its receipt verified.
async function liveChannel(records: Records, rpc: string, node: ReturnType<typeof deploymentAztecNode>): Promise<void> {
  const { executor, broadcaster } = records.channel!;
  requireEqual(cast(rpc, ['codehash', executor.address]), executor.codeHash, 'OperationExecutor code hash');
  const instance = await node.getContract(AztecAddress.fromStringUnsafe(broadcaster.address), 'checkpointed');
  requireValue(
    instance && equalHex(instance.currentContractClassId.toString(), broadcaster.classId),
    'Broadcaster is not visible at the checkpointed tip',
  );
}

// The units whose contracts or entry a deposit resolves through. A funded smoke runs when one of them moves.
const smokeRoles = ['bridge', 'accounts', 'nameCore', 'operator'] as const;

// The funded-deposit step of a smoke: `passed` carries the sweep evidence; `skipped` means no relayer served the
// Portal when the smoke ran, so the step has not been exercised yet.
export type DepositStatus = 'passed' | 'skipped';

export function depositStatus(smoke: Json): DepositStatus {
  const deposit = record(smoke.fundedDeposit, 'funded-deposit exercise');
  const status = deposit.status;
  requireValue(status === 'passed' || status === 'skipped', 'funded-deposit status must be passed or skipped');
  return status;
}

// The warnings an entry carries for its smoke evidence.
export function smokeWarnings(smoke: Json | undefined): string[] {
  return smoke && depositStatus(smoke) === 'skipped' ? [skippedDepositWarning] : [];
}

// Whether an app entry needs fresh smoke evidence: it has none yet, a deposit-path unit moved since it ran, or its
// deposit step was skipped and a relayer serves the Portal now. A repeat skip changes nothing in the entry,
// so it publishes no revision; a pass clears the warning and does.
export function smokeRequired(store: Store, records: Records, serving: ServingRelayer | null = null): boolean {
  if (!records.nameCore) return false;
  const current = readCurrent(store, entryUnit, records.request.deploymentId);
  if (!current?.record.smoke) return true;
  const smoke = record(current.record.smoke, 'entry smoke');
  if (depositStatus(smoke) === 'skipped' && serving) return true;
  return smokeRoles.some(role => {
    const ref = records.request[role];
    return !ref || !sameRef(smoke[role] as CatalogRef | undefined, ref);
  });
}

const metadataAbi = parseAbi([
  'struct K1Point { uint256 x; uint256 y; }',
  'struct ResolverOperator { K1Point publicKey; bytes32 l2Address; string url; address oxidePortal; }',
  'function getResolverOperator(address resolverOperator) view returns (ResolverOperator)',
  'function balanceOf(address account) view returns (uint256)',
  'function ownerOf(bytes32 nameHash) view returns (address)',
]);

function l1Receipt(rpc: string, hash: string, to: string): Json {
  const receipt = record(parseJson(cast(rpc, ['receipt', hash, '--json']), 'L1 transaction receipt'), 'L1 receipt');
  requireValue(
    ['0x1', 1, 'success'].includes(receipt.status as string | number) && equalHex(receipt.to, to),
    `transaction ${hash} did not succeed at expected contract`,
  );
  return receipt;
}

// Checks smoke evidence against the entry's units and the chain: the test name, the CCIP proof through the
// operator's gateway and, when the deposit step ran, the watcher's L2 broadcast and the L1 sweep through this
// entry's channel executor into this Portal. Whichever relayer swept it is a note in the evidence, not a check.
export async function verifySmokeEvidence(records: Records, evidence: Json, rpc: string): Promise<void> {
  const { bridge, seed, channel, nameCore, operator, accounts } = records;
  requireValue(nameCore && operator && accounts && channel, 'smoke evidence belongs to an app entry');
  for (const role of ['accounts', 'nameCore', 'operator'] as const)
    requireValue(sameRef(evidence[role] as CatalogRef, records.request[role]!), `smoke evidence is for another ${role} revision`);
  const client = createPublicClient({ transport: http(rpc) });
  const registration = record(evidence.registration, 'smoke registration');
  const name = stringField(registration.name, 'smoke name');
  const nameHash = stringField(registration.nameHash, 'smoke name hash', bytes32);
  requireValue(name.endsWith('.oxide.eth') && namehash(name).toLowerCase() === nameHash.toLowerCase(),
    'smoke name hash differs from the registered name');
  l1Receipt(rpc,
    stringField(registration.sweepTxHash, 'registration sweep transaction', /^0x[a-fA-F0-9]{64}$/),
    stringField(registration.sipa, 'registration SIPA', address));
  const owner = await client.readContract({
    address: accounts.contracts.nameRegistry.toLowerCase() as Address,
    abi: metadataAbi,
    functionName: 'ownerOf',
    args: [nameHash as `0x${string}`],
  });
  requireValue(equalHex(owner, stringField(registration.account, 'registered account', address)),
    'the test name is owned by another account');
  const resolver = nameCore.contracts.resolver;
  const publicUrl = stringField(record(operator.runtime, 'operator runtime').public_url, 'public gateway URL');
  const proof = record(evidence.ccip, 'smoke CCIP proof');
  const url = stringField(proof.url, 'CCIP URL');
  requireValue(url.startsWith(`${publicUrl}/`), "CCIP proof did not use the operator's gateway");
  const extraData = stringField(proof.extraData, 'CCIP extra data', /^0x[a-fA-F0-9]+$/);
  const resolveWithProof = (bytes: string) =>
    call(rpc, resolver, 'resolveWithProof(bytes,bytes)(bytes)', [bytes, extraData]).toLowerCase();
  // The gateway allocates a fresh SIPA on every request, so check the captured answer on-chain.
  requireValue(
    resolveWithProof(stringField(proof.response, 'captured CCIP response', /^0x[a-fA-F0-9]+$/)) ===
      stringField(proof.expectedResult, 'expected CCIP result', /^0x[a-fA-F0-9]+$/).toLowerCase(),
    'on-chain Resolver result differs from the smoke client',
  );
  if (depositStatus(evidence) === 'skipped') {
    stringField(record(evidence.fundedDeposit, 'funded-deposit exercise').reason, 'skipped deposit reason');
    return;
  }
  const deposit = record(evidence.fundedDeposit, 'funded-deposit exercise');
  const amount = BigInt(stringField(deposit.amount, 'funded deposit amount', /^[1-9][0-9]*$/));
  const sipa = stringField(deposit.sipa, 'test SIPA', address);
  const portal = bridge.portal;
  const relayerHash = stringField(deposit.relayerTxHash, 'relayer sweep transaction', /^0x[a-fA-F0-9]{64}$/);
  const sweep = l1Receipt(rpc, relayerHash, channel.executor.address);
  const logs = Array.isArray(sweep.logs) ? sweep.logs.map(value => record(value, 'sweep log')) : [];
  const emitted = (at: string, signature: string) => {
    const topic = keccak256(stringToHex(signature));
    return logs.some(log => equalHex(log.address, at) && Array.isArray(log.topics) && equalHex(log.topics[0], topic));
  };
  requireValue(emitted(portal, 'Deposit(bytes32,uint256,bytes32,uint256)'), 'the sweep emitted no Portal deposit');
  requireValue(emitted(sipa, 'Sweep(uint256,uint256)'), 'the relayer transaction did not sweep the test SIPA');
  requireValue(equalHex(deposit.token, seed.underlyingAddress), 'funded-deposit token differs from Portal underlying');
  const balances = Array.isArray(deposit.balances) ? deposit.balances.map(value => record(value, 'balance')) : [];
  for (const holder of [sipa, portal]) {
    const balance = balances.find(item => equalHex(item.address, holder));
    requireValue(balance, `missing balance evidence for ${holder}`);
    for (const point of ['before', 'after'] as const) {
      const observed = await client.readContract({
        address: seed.underlyingAddress.toLowerCase() as Address,
        abi: metadataAbi,
        functionName: 'balanceOf',
        args: [holder.toLowerCase() as Address],
        blockNumber: BigInt(stringField(balance[`${point}Block`], `${point} block`, /^[0-9]+$/)),
      });
      requireValue(observed === BigInt(String(balance[point])), `token balance ${point} differs from on-chain history`);
    }
    if (equalHex(holder, sipa))
      requireValue(BigInt(String(balance.before)) >= amount && BigInt(String(balance.after)) === 0n, 'test SIPA was not emptied');
    else requireValue(BigInt(String(balance.after)) > BigInt(String(balance.before)), 'Portal balance did not increase');
  }
  const l2Receipt = await deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL')).getTxReceipt(
    TxHash.fromString(stringField(deposit.l2TxHash, 'L2 broadcast transaction', /^0x[a-fA-F0-9]{64}$/)),
  );
  requireValue(
    [TxStatus.CHECKPOINTED, TxStatus.PROVEN, TxStatus.FINALIZED].includes(l2Receipt.status as TxStatus) &&
      l2Receipt.executionResult === TxExecutionResult.SUCCESS,
    'the watcher broadcast is not a checkpointed, successful L2 transaction',
  );
}

// Checks 16 to 20 against live state: the registry points at name-core, the operator entry is the one recorded,
// and the gateway still serves a proof the Resolver accepts. A smoke whose deposit step was skipped leaves the
// entry with a warning until a later smoke passes it.
async function liveFull(records: Records, rpc: string, smoke: Json | undefined, warnings: string[]): Promise<void> {
  const { accounts, nameCore, operator } = records;
  const registry = accounts!.contracts.nameRegistry;
  requireEqual(call(rpc, registry, 'resolver()(address)'), nameCore!.contracts.resolver, 'NameRegistry resolver');
  requireEqual(
    call(rpc, registry, 'registrationController()(address)'),
    nameCore!.contracts.registrationController,
    'NameRegistry controller',
  );
  const live = await createPublicClient({ transport: http(rpc) }).readContract({
    address: accounts!.contracts.accountMetadataRegistry.toLowerCase() as Address,
    abi: metadataAbi,
    functionName: 'getResolverOperator',
    args: [operator!.operator.toLowerCase() as Address],
  });
  requireValue(
    live.url === operator!.entry.url &&
      equalHex(live.oxidePortal, operator!.entry.oxidePortal) &&
      equalHex(live.l2Address, operator!.entry.l2Address) &&
      live.publicKey.x.toString() === operator!.entry.publicKey.x &&
      live.publicKey.y.toString() === operator!.entry.publicKey.y,
    'the live operator entry differs from the operator receipt',
  );
  if (!smoke) return;
  warnings.push(...smokeWarnings(smoke));
  const ccip = record(smoke.ccip, 'smoke CCIP request');
  const response = await fetch(stringField(ccip.url, 'CCIP URL'), { signal: AbortSignal.timeout(30_000) });
  requireValue(response.ok, `resolver gateway returned HTTP ${response.status}`);
  const proof = stringField(record(await response.json(), 'gateway response').data, 'gateway proof', /^0x[a-fA-F0-9]+$/);
  const resolved = call(rpc, nameCore!.contracts.resolver, 'resolveWithProof(bytes,bytes)(bytes)', [
    proof,
    stringField(ccip.extraData, 'CCIP extra data', /^0x[a-fA-F0-9]+$/),
  ]);
  requireValue(/^0x0{24}[a-fA-F0-9]{40}$/.test(resolved), 'the Resolver rejected the gateway proof');
}

// The gateway check replays the newest smoke's CCIP request; before a required smoke runs there is none to replay.
export async function liveChecks(records: Records, store: Store, smoke?: Json, needsSmoke = false): Promise<LiveState> {
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const warnings: string[] = [];
  await liveBridge(records, rpc, node, warnings);
  if (records.channel) await liveChannel(records, rpc, node);
  if (records.nameCore) {
    const stored = readCurrent(store, entryUnit, records.request.deploymentId)?.record.smoke as Json | undefined;
    const evidence = smoke ?? (needsSmoke ? undefined : stored);
    if (smoke) await verifySmokeEvidence(records, smoke, rpc);
    await liveFull(records, rpc, evidence, warnings);
  }
  return { warnings };
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function entryPlanSha256(entry: Entry): string {
  const { gitSha: _gitSha, deployedAt: _deployedAt, updatedAt: _updatedAt, ...facts } = entry;
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

export async function composeDeployment(args: string[]): Promise<void> {
  const smokeAt = args.indexOf('--smoke');
  const smokeFile = smokeAt === -1 ? undefined : args[smokeAt + 1];
  const rest = smokeAt === -1 ? args : [...args.slice(0, smokeAt), ...args.slice(smokeAt + 2)];
  const [mode, deploymentId, type, directory, bucket, ...refFiles] = rest;
  requireValue(
    (mode === 'plan' || mode === 'publish') && deploymentId && type && directory && bucket &&
      (smokeAt === -1 || smokeFile),
    'usage: compose_deployment plan|publish DEPLOYMENT_ID TYPE OUT_DIR BUCKET BRIDGE_REF FLEET_REF ' +
      '[CHANNEL_REF [ACCOUNTS_REF NAME_CORE_REF OPERATOR_REF]] [--smoke SMOKE_EVIDENCE_JSON]',
  );
  const environment = deployEnvironment().name;
  const request = parseRequest(
    deploymentId,
    type,
    refFiles.map(file => parseJson(readFileSync(file), file)),
    environment,
  );
  const gitSha = mode === 'publish' ? cleanCommit() : output('git', ['rev-parse', 'HEAD']);
  const store = s3Store(bucket, environment);
  const records = resolveRecords(request, store);
  const serving = await servingRelayer(store, {
    deploymentId,
    portal: records.bridge.portal,
    rollupVersion: records.bridge.rollupVersion,
    token: environmentToken(records.seed),
  });
  const needsSmoke = smokeRequired(store, records, serving);
  const smoke = smokeFile ? record(parseJson(readFileSync(smokeFile), smokeFile), 'smoke evidence') : undefined;
  requireValue(
    mode === 'plan' || !needsSmoke || smoke,
    'the entry needs fresh smoke evidence; run names_smoke and pass its evidence with --smoke',
  );
  const live = await liveChecks(records, store, smoke, needsSmoke);
  const now = new Date().toISOString();
  const entry = buildEntry(records, live, { gitSha, deployedAt: now, updatedAt: now });
  const plan = planEntry(store, records, entry, smoke);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJson(path.join(directory, 'serving-relayer.json'), serving);
  writeFileSync(path.join(directory, 'smoke-required'), `${needsSmoke && !smoke}\n`, { mode: 0o600 });
  writeJson(path.join(directory, 'request.json'), request);
  const planSha256 = entryPlanSha256(entry);
  writeFileSync(path.join(directory, 'entry-plan.sha256'), `${planSha256}\n`, { mode: 0o600 });
  if (mode === 'publish' && process.env.EXPECTED_ENTRY_PLAN_SHA256) {
    requireValue(
      planSha256 === process.env.EXPECTED_ENTRY_PLAN_SHA256,
      'entry facts changed after the composition plan; review the new plan before publishing',
    );
  }
  if (!plan.changed) {
    writeJson(path.join(directory, 'entry.json'), plan.current!.record.entry);
    if (mode === 'publish') writeJson(path.join(directory, 'entry-ref.json'), plan.current!.ref);
    console.log(`Deployment ${deploymentId} is unchanged; nothing to publish`);
    return;
  }
  if (mode === 'plan') {
    writeJson(
      path.join(directory, 'entry.json'),
      plan.current ? { ...entry, deployedAt: plan.current.record.entry.deployedAt } : entry,
    );
    console.log(
      `Deployment ${deploymentId} would publish a ${plan.current ? 'new revision' : 'first entry'}` +
        ` (${entry.deploymentType}, warnings: ${entry.warnings.join(', ') || 'none'})`,
    );
    return;
  }
  // The composer is the only writer of these paths; the pointer write fails if another run moved it meanwhile.
  const { ref, record: published } = publishEntry(store, plan);
  writeJson(path.join(directory, 'entry.json'), published.entry);
  writeJson(path.join(directory, 'entry-ref.json'), ref);
  console.log(JSON.stringify(ref, null, 2));
}
