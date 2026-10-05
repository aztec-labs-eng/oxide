import { AztecAddress } from '@aztec/aztec.js/addresses';

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Address, createPublicClient, http } from 'viem';

import { type BridgeReceipt, type DeploymentProof, bridgeUnit, readBridge } from '../bridge/bridge_receipt.js';
import { verifyCheckpointedL2Token } from '../bridge/check_checkpointed_l2_token.js';
import { type BridgeSeed, parseSeed } from '../bridge/parse_bridge_seed.js';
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
import { type ChainIdentity, deployEnvironment, environmentChain } from '../lib/environment.js';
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
  requireCurrentRevision,
  requireSatisfied,
  s3Store,
} from '../lib/unit_record.js';
import { type RelayerReceipt, relayerUnit, requireRelayerRunning } from '../relayer/relayer.js';
import { requireCurrentNameStack } from '../resolver/name_stack_receipt.js';
import { type NameStackReceipt, nameStackUnit } from '../resolver/name_stack_record.js';
import { type FleetReceipt, fleetUnit } from '../tee/fleet_record.js';
import { type HostRelease, parseHostRelease, requireHostBridge } from '../tee/host_release.js';

type Json = Record<string, unknown>;

export const deploymentTypes = ['oxide-bridge', 'oxide-relayed', 'oxide-full'] as const;
export type DeploymentType = (typeof deploymentTypes)[number];

const zeroAddress = `0x${'0'.repeat(40)}`;
// keccak256 of the all-zero PCR0 that Nitro reports in debug mode.
const debugPcr0Hash = '0xc980e59163ce244bb4bb6211f48c7b46f88a4f40943e84eb99bdc41e129bd293';
const defaultMinRelayerBalanceWei = 50_000_000_000_000_000n;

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
  portalOwner: string;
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

export type RelayedEntry = BridgeEntry & {
  operationExecutor: string;
  l2Broadcaster: string;
  withdrawalProtocol: 'l1-operation';
  relayerAddress: string;
};

export type FullEntry = RelayedEntry & {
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

export type Entry = BridgeEntry | RelayedEntry | FullEntry;

export type ComposeRequest = {
  deploymentId: string;
  deploymentType: DeploymentType;
  bridge: CatalogRef;
  fleet: CatalogRef;
  relayer?: CatalogRef;
  nameStack?: CatalogRef;
};

export type Records = {
  request: ComposeRequest;
  environment: string;
  bridge: BridgeReceipt;
  chain: ChainIdentity;
  seed: BridgeSeed;
  fleetId: string;
  fleet: FleetReceipt;
  host: HostRelease;
  relayer?: RelayerReceipt;
  channel?: ChannelReceipt;
  nameStackId?: string;
  nameStack?: NameStackReceipt;
  provisioned?: NameStackReceipt;
};

function equalHex(actual: unknown, expected: unknown): boolean {
  return String(actual).toLowerCase() === String(expected).toLowerCase();
}

function rank(type: DeploymentType): number {
  return deploymentTypes.indexOf(type);
}

export function parseRequest(deploymentId: string, type: string, refs: unknown[], environment: string): ComposeRequest {
  parseUnitId('entry', deploymentId, 'deployment ID');
  requireValue((deploymentTypes as readonly string[]).includes(type), `unknown deployment type: ${type}`);
  const deploymentType = type as DeploymentType;
  const count = rank(deploymentType) + 2;
  requireValue(refs.length === count, `${deploymentType} takes exactly ${count} receipt references`);
  const kinds = ['bridge', 'fleet', 'relayer', 'nameStack'] as const;
  const units = refs.map((ref, index) => parseRevisionRef(ref, environment, kinds[index]!));
  const ids = [deploymentId, ...units.map(unit => unit.id)];
  requireValue(new Set(ids).size === ids.length, 'unit IDs must be distinct across kinds');
  const [bridge, fleet, relayer, nameStack] = units;
  return {
    deploymentId,
    deploymentType,
    bridge: bridge!.ref,
    fleet: fleet!.ref,
    ...(relayer === undefined ? {} : { relayer: relayer.ref }),
    ...(nameStack === undefined ? {} : { nameStack: nameStack.ref }),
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

  const fleet = readRecord(store, fleetUnit, request.fleet);
  const fleetId = fleet.id;
  // The fleet and its host depend on the bridge by identity: any revision of this bridge serves.
  requireSatisfied(fleet.requires.bridge, request.bridge, bridge, 'fleet serves another bridge');
  requireCurrentRevision(
    store,
    fleetUnit,
    fleetId,
    request.fleet,
    "fleet reference is not the fleet's current revision",
  );
  const host = parseHostRelease(store.fetch(fleet.host), environment);
  requireHostBridge(host, bridge, request.bridge);
  const services = fleet.outputs.services;
  stringField(services.router_url, 'fleet router URL', /^https:\/\/[^/@]+$/);
  for (const name of ['registrar', 'router'] as const) {
    const image = record(store.fetch(fleet.services[name]), `${name} record`);
    requireValue(
      image.service === name && image.image === services[`${name}_image`],
      `${name} record differs from the image the fleet applied`,
    );
  }
  const records: Records = { request, environment, bridge, chain, seed, fleetId, fleet, host };
  if (!request.relayer) return records;

  const relayer = readRecord(store, relayerUnit, request.relayer);
  const relayerId = relayer.id;
  requireValue(relayer.stage === 'verified', 'relayer receipt is not a verified submitting relayer');
  // The relayer uses the periphery addresses, so its bridge dependency is exact: this very revision.
  requireSatisfied(relayer.requires.bridge, request.bridge, bridge, 'relayer serves another bridge revision');
  requireValue(
    equalHex(record(relayer.runtime, 'relayer runtime').portal_address, bridge.portal),
    'relayer serves another Portal',
  );
  requireCurrentRevision(
    store,
    relayerUnit,
    relayerId,
    request.relayer,
    "relayer reference is not the relayer's current revision",
  );
  const channel = readRecord(store, channelUnit, relayer.requires.channel!.ref);
  // The relayer's router URL is fixed for its fleet ID, and must be the one this entry's fleet serves.
  requireSatisfied(relayer.requires.fleet, request.fleet, fleet, 'relayer takes its enclave URL from another fleet');
  const relayerFleet = readRecord(store, fleetUnit, relayer.requires.fleet!.ref);
  requireValue(
    relayerFleet.outputs.services.router_url === services.router_url,
    'relayer takes its enclave URL from another router',
  );
  Object.assign(records, { relayer, channel });
  if (!request.nameStack) return records;

  const nameStack = readRecord(store, nameStackUnit, request.nameStack);
  const nameStackId = nameStack.id;
  requireValue(nameStack.stage === 'activated', 'name stack receipt is not an activated name stack');
  requireCurrentRevision(
    store,
    nameStackUnit,
    nameStackId,
    request.nameStack,
    "name stack reference is not the name stack's current revision",
  );
  const provisioned = readRecord(store, nameStackUnit, nameStack.provisioned);
  requireValue(
    provisioned.stage === 'provisioned' && provisioned.id === nameStackId,
    'activation names another provisioned receipt',
  );
  requireValue(
    equalHex(record(provisioned.contracts, 'name stack contracts').portalAddress, bridge.portal),
    'name stack contracts reference another Portal',
  );
  // The activated revision shares the provisioned revision's anchor, so its dependencies speak for both.
  requireSatisfied(nameStack.requires.bridge, request.bridge, bridge, 'name stack serves another bridge');
  requireSatisfied(
    nameStack.requires.channel,
    relayer.requires.channel!.ref,
    channel,
    'name stack anchors differ from the entry',
  );
  requireSatisfied(
    nameStack.requires.relayer,
    request.relayer,
    relayer,
    'name stack was activated with another relayer',
  );
  return Object.assign(records, { nameStackId, nameStack, provisioned });
}

export type LiveState = { portalOwner: string; warnings: string[] };

export type EntryMeta = { gitSha: string; deployedAt: string; updatedAt: string };

// Parses the records into the type's full list of flat fields.
export function buildEntry(records: Records, live: LiveState, meta: EntryMeta): Entry {
  const { bridge, seed, fleet, host } = records;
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
    // `token` is the environment's token, the one users hold and deposit. A Sky bridge holds sUSDS but its
    // users still deal in DAI, so the seed's pinned DAI is the token and `underlying` names the Portal's asset.
    token: seed.withdrawalExecutor?.dai.address ?? seed.underlyingAddress,
    underlying: seed.underlyingAddress,
    portal: bridge.portal,
    portalOwner: live.portalOwner,
    l2Token: bridge.token,
    rollupVersion: bridge.rollupVersion,
    certManager: bridge.certManager,
    nitroValidator: bridge.nitroValidator,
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
    // The relayer derives its enclave URL the same way (oxide-relayer config/deployment_receipts.ts).
    enclaveUrl: new URL('/rpc', stringField(services.router_url, 'fleet router URL')).href,
  };
  if (!records.relayer || !records.channel) return bridgeEntry;
  const relayed: RelayedEntry = {
    ...bridgeEntry,
    operationExecutor: records.channel.executor.address,
    l2Broadcaster: records.channel.broadcaster.address,
    withdrawalProtocol: 'l1-operation',
    relayerAddress: stringField(records.relayer.signerAddress, 'relayer signer address', address),
  };
  if (!records.provisioned) return relayed;
  const contracts = record(records.provisioned.contracts, 'name stack contracts');
  const contract = (name: string) => stringField(contracts[name], `name stack ${name}`, address);
  const publicUrl = stringField(
    record(records.provisioned.runtime, 'name stack runtime').public_url,
    'resolver public URL',
    /^https:\/\/[^@]+$/,
  );
  return {
    ...relayed,
    nameRegistry: contract('nameRegistryAddress'),
    accountMetadataRegistry: contract('accountMetadataRegistryAddress'),
    registrationController: contract('registrationControllerAddress'),
    namePortal: contract('namePortalAddress'),
    sipaFactory: contract('sipaFactoryAddress'),
    sipaRecoveryProtocol: 'account',
    depositSIPAImplementation: contract('depositSIPAAddress'),
    registrationSIPAImplementation: contract('registrationSIPAAddress'),
    updateMetadataSIPAImplementation: contract('updateMetadataSIPAAddress'),
    ...(contracts.depositSubsidyAddress ? { depositSubsidy: contract('depositSubsidyAddress') } : {}),
    sipaResolver: contract('resolverAddress'),
    resolverProofVerifier: contract('resolverVerifierAddress'),
    zkTranscriptLib: contract('resolverTranscriptAddress'),
    accountFactory: stringField(
      record(records.provisioned.accountFactoryPins, 'account factory pins').factory,
      'account factory',
      address,
    ),
    entryPoint: contract('entryPointAddress'),
    paymaster: zeroAddress,
    resolverGatewayUrl: `${publicUrl.replace(/\/+$/, '')}/{sender}/{data}.json`,
    resolverOperator: stringField(records.nameStack!.resolverOperator, 'resolver operator', address),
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

type EntryBody = Json & { entry: Entry };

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
    ...(request.relayer && records.relayer ? { relayer: dependency('exact', request.relayer, records.relayer) } : {}),
    ...(request.nameStack && records.nameStack
      ? { nameStack: dependency('exact', request.nameStack, records.nameStack) }
      : {}),
  };
}

export type EntryPlan = { current?: Current<EntryBody>; candidate: Candidate<EntryBody>; changed: boolean };

// Plans the entry's next revision. It is published only when a field other than provenance changes or a pinned
// revision moves.
export function planEntry(store: Store, records: Records, entry: Entry): EntryPlan {
  const id = records.request.deploymentId;
  const current = readCurrent(store, entryUnit, id);
  if (current) {
    const stored = current.record.entry;
    requireValue(
      rank(entry.deploymentType) >= rank(stored.deploymentType),
      `lowering ${stored.deploymentType} to ${entry.deploymentType} would strand names and SIPA addresses`,
    );
  } else {
    requireValue(
      !entry.warnings.includes('portal-frozen'),
      'the Portal is frozen; a new deployment that can only refund is not published',
    );
  }
  const candidate: Candidate<EntryBody> = { stage: 'composed', requires: entryRequires(records), entry };
  const { value } = planRevision(store, entryUnit, id, candidate, entryOptions(current));
  return { current, candidate, changed: value !== undefined };
}

// The first revision's deployment time stays; the current entry must be the one the plan read.
function entryOptions(current: Current<EntryBody> | undefined) {
  return {
    expected: current?.ref ?? null,
    carry: (stored: Current<EntryBody>, next: Candidate<EntryBody>) => ({
      ...next,
      entry: { ...next.entry, deployedAt: stored.record.entry.deployedAt },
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

// Checks 7 to 9, the periphery and the bridge warnings.
async function liveBridge(
  records: Records,
  rpc: string,
  node: ReturnType<typeof deploymentAztecNode>,
  warnings: string[],
): Promise<string> {
  const { bridge, chain, seed, host, fleet } = records;
  requireValue(cast(rpc, ['chain-id']) === String(bridge.l1ChainId), 'L1 RPC chain differs from bridge receipt');
  requireEqual(cast(rpc, ['block', '0', '--field', 'hash']), bridge.l1GenesisHash, 'L1 genesis');
  const portal = bridge.portal;
  requireEqual(cast(rpc, ['codehash', portal]), bridge.portalDeployment.codeHash, 'Portal code hash');
  requireValue(call(rpc, portal, '$initialized()(bool)') === 'true', 'Portal is not initialized');
  for (const [signature, expected, name] of [
    ['$l2Portal()(bytes32)', bridge.token, 'Portal L2 token'],
    ['UNDERLYING()(address)', seed.underlyingAddress, 'Portal underlying'],
    ['REGISTRY()(address)', chain.registryAddress, 'Portal Registry'],
    ['ROLLUP()(address)', chain.rollup, 'Portal Rollup'],
    ['INBOX()(address)', chain.inbox, 'Portal Inbox'],
    ['OUTBOX()(address)', chain.outbox, 'Portal Outbox'],
    ['TEE_CERT_MANAGER()(address)', bridge.certManager, 'Portal CertManager'],
    ['TEE_NITRO_VALIDATOR()(address)', bridge.nitroValidator, 'Portal NitroValidator'],
    ['FROZEN_NOTES_REFUND_VERIFIER()(address)', bridge.frozenNotesRefundVerifier, 'frozen-notes verifier'],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER()(address)', bridge.frozenDepositRefundVerifier, 'frozen-deposit verifier'],
    [
      'UNPROCESSED_DEPOSIT_REFUND_VERIFIER()(address)',
      bridge.unprocessedDepositRefundVerifier,
      'unprocessed-deposit verifier',
    ],
  ] as [string, unknown, string][])
    requireEqual(call(rpc, portal, signature), expected, name);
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
  await verifyCheckpointedL2Token(node, bridge.token, portal, String(bridge.l1ChainId), bridge.rollup);

  const pcr0Hash = run('cast', ['keccak', `0x${host.measurements.PCR0}`]).stdout.trim();
  requireValue(bytes32.test(pcr0Hash) && !equalHex(pcr0Hash, debugPcr0Hash), 'host PCR0 is the debug PCR0');
  requireValue(
    call(rpc, portal, '$approvedTeePcr0(bytes32)(bool)', [pcr0Hash]) === 'true',
    'host PCR0 is not approved on the Portal',
  );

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
  return stringField(call(rpc, portal, 'owner()(address)'), 'Portal owner', address);
}

// Checks 14 and 15 and the relayer warning.
async function liveRelayed(
  records: Records,
  rpc: string,
  node: ReturnType<typeof deploymentAztecNode>,
  warnings: string[],
): Promise<void> {
  const channel = records.channel!;
  const relayer = records.relayer!;
  const { executor, broadcaster } = channel;
  requireEqual(cast(rpc, ['codehash', executor.address]), executor.codeHash, 'OperationExecutor code hash');
  const instance = await node.getContract(AztecAddress.fromStringUnsafe(broadcaster.address), 'checkpointed');
  requireValue(
    instance && equalHex(instance.currentContractClassId.toString(), broadcaster.classId),
    'Broadcaster is not visible at the checkpointed tip',
  );
  const foundation = record(relayer.foundation, 'relayer foundation outputs');
  await requireRelayerRunning(
    {
      aws_region: stringField(foundation.aws_region, 'relayer AWS region'),
      environment: records.environment,
      relayer_id: relayer.id,
      portal_address: records.bridge.portal.toLowerCase(),
    },
    foundation,
    record(relayer.runtime, 'relayer runtime outputs'),
    'submission',
  );
  const minimum = BigInt(process.env.DEPLOYMENT_MIN_RELAYER_BALANCE_WEI ?? defaultMinRelayerBalanceWei);
  const balance = await createPublicClient({ transport: http(rpc) }).getBalance({
    address: String(relayer.signerAddress).toLowerCase() as Address,
  });
  if (balance < minimum) warnings.push('relayer-signer-low-balance');
}

// Checks 16 to 20 against live state.
async function liveFull(records: Records, store: Store, rpc: string): Promise<void> {
  const current = await requireCurrentNameStack(store, records.nameStackId!);
  requireValue(current.ref.path === records.request.nameStack!.path, 'name stack moved during composition');
  const contracts = record(records.provisioned!.contracts, 'name stack contracts');
  requireEqual(
    call(rpc, String(contracts.nameRegistryAddress), 'resolver()(address)'),
    contracts.resolverAddress,
    'NameRegistry resolver',
  );
  const ccip = record(record(records.nameStack!.smoke, 'activation smoke').ccip, 'activation CCIP request');
  const response = await fetch(stringField(ccip.url, 'CCIP URL'), { signal: AbortSignal.timeout(30_000) });
  requireValue(response.ok, `resolver gateway returned HTTP ${response.status}`);
  const proof = stringField(
    record(await response.json(), 'gateway response').data,
    'gateway proof',
    /^0x[a-fA-F0-9]+$/,
  );
  const resolved = call(rpc, String(contracts.resolverAddress), 'resolveWithProof(bytes,bytes)(bytes)', [
    proof,
    stringField(ccip.extraData, 'CCIP extra data', /^0x[a-fA-F0-9]+$/),
  ]);
  requireValue(/^0x0{24}[a-fA-F0-9]{40}$/.test(resolved), 'the Resolver rejected the gateway proof');
}

export async function liveChecks(records: Records, store: Store): Promise<LiveState> {
  const rpc = stringField(process.env.ETH_RPC_URL, 'ETH_RPC_URL');
  const node = deploymentAztecNode(stringField(process.env.AZTEC_NODE_URL, 'AZTEC_NODE_URL'));
  const warnings: string[] = [];
  const portalOwner = await liveBridge(records, rpc, node, warnings);
  if (records.relayer) await liveRelayed(records, rpc, node, warnings);
  if (records.nameStack) await liveFull(records, store, rpc);
  return { portalOwner, warnings };
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function entryPlanSha256(entry: Entry): string {
  const { gitSha: _gitSha, deployedAt: _deployedAt, updatedAt: _updatedAt, ...facts } = entry;
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

export async function composeDeployment(args: string[]): Promise<void> {
  const [mode, deploymentId, type, directory, bucket, ...refFiles] = args;
  requireValue(
    (mode === 'plan' || mode === 'publish') && deploymentId && type && directory && bucket,
    'usage: compose_deployment plan|publish DEPLOYMENT_ID TYPE OUT_DIR BUCKET BRIDGE_REF FLEET_REF ' +
      '[RELAYER_REF [NAME_STACK_REF]]',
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
  const live = await liveChecks(records, store);
  const now = new Date().toISOString();
  const entry = buildEntry(records, live, { gitSha, deployedAt: now, updatedAt: now });
  const plan = planEntry(store, records, entry);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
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
