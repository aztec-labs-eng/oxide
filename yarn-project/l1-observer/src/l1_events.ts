import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { type Address, type PublicClient, getAddress, parseAbi, parseAbiItem } from 'viem';

import { type DeploymentManifest, distinctAddresses } from './deployment_manifest.js';
import { type WatchedPortal, watchedPortals } from './portal_watch.js';
import { type ProtocolEventCounts, scanProtocolEvents } from './protocol_events.js';

const STATE_SCHEMA_VERSION = 1;
const MAX_BLOCKS_PER_RUN = 2_000n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const REGISTRY_ABI = parseAbi(['function registrationController() view returns (address)']);
const DEPOSIT_EVENT = parseAbiItem(
  'event Deposit(bytes32 indexed recipientCommitment, uint256 amount, bytes32 key, uint256 index)',
);
const WITHDRAWAL_OR_REFUND_EVENT = parseAbiItem(
  'event WithdrawalOrRefund(uint8 indexed flow, bytes32 indexed nullifier, address indexed executor, uint256 executionAmount)',
);
const WITHDRAWAL_FLOW = 0;
const TIP_RELEASED_EVENT = parseAbiItem('event TipReleased(address indexed to, uint256 amount)');
const CONTROLLER_UPDATED_EVENT = parseAbiItem(
  'event RegistrationControllerUpdated(address indexed oldController, address indexed newController)',
);
const TERMS_APPLIED_EVENT = parseAbiItem(
  'event TermsApplied(address indexed owner, bytes32 indexed nameHash, uint256 fee, uint256 minDeposit, uint256 nonce, uint256 deadline)',
);

export interface L1EventStats {
  lastFinalizedBlock?: bigint;
  depositCount: bigint;
  depositVolume: bigint;
  withdrawalCount: bigint;
  withdrawalVolume: bigint;
  refundCount: bigint;
  refundVolume: bigint;
  registrationCount: bigint;
  registrationFees: bigint;
  tipReleasedCount: bigint;
  tipReleasedVolume: bigint;
  registrationControllers: Address[];
  knownPortals: WatchedPortal[];
  provenCheckpoints: ProvenCheckpoint[];
  fpcLastFundedAt?: bigint;
  finalized?: { number: bigint; timestamp: bigint };
  protocolEvents?: ProtocolEventCounts;
}

export interface ProvenCheckpoint {
  rollup: Address;
  number: bigint;
  changedAt: bigint;
}

export interface EventStateStore {
  load(): Promise<L1EventStats>;
  save(state: L1EventStats): Promise<void>;
}

export class SsmEventStateStore implements EventStateStore {
  constructor(
    private readonly parameterName: string,
    private readonly client: SSMClient,
  ) {}

  async load(): Promise<L1EventStats> {
    const result = await this.client.send(new GetParameterCommand({ Name: this.parameterName }));
    if (!result.Parameter?.Value) {
      throw new Error(`SSM parameter ${this.parameterName} has no value`);
    }
    return parseEventState(result.Parameter.Value);
  }

  async save(state: L1EventStats): Promise<void> {
    await this.client.send(
      new PutParameterCommand({
        Name: this.parameterName,
        Overwrite: true,
        Type: 'String',
        Value: serializeEventState(state),
      }),
    );
  }
}

export async function updateEventStats(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  store: EventStateStore;
}): Promise<L1EventStats> {
  const [loaded, finalized] = await Promise.all([args.store.load(), readFinalizedBlock(args.client)]);
  const finalizedBlock = finalized.number;
  const knownPortals = rememberPortals(args.manifest, loaded.knownPortals);
  const state = { ...loaded, knownPortals };
  if (state.lastFinalizedBlock === undefined) {
    return { ...(await initializeEventState(args, state, finalizedBlock)), finalized };
  }
  if (state.lastFinalizedBlock >= finalizedBlock) {
    if (knownPortals.length !== loaded.knownPortals.length) {
      await args.store.save(state);
    }
    return { ...state, finalized };
  }
  const toBlock = min(state.lastFinalizedBlock + MAX_BLOCKS_PER_RUN, finalizedBlock);
  const delta = await scanEventRange(args.client, args.manifest, {
    state,
    range: { fromBlock: state.lastFinalizedBlock + 1n, toBlock },
  });
  const updated = addDelta(state, delta, toBlock);
  await args.store.save(updated);
  return { ...updated, finalized };
}

function rememberPortals(manifest: DeploymentManifest, remembered: readonly WatchedPortal[]): WatchedPortal[] {
  const known = new Set(remembered.map(entry => entry.portal.toLowerCase()));
  const added = manifest.deployments
    .filter(deployment => !known.has(deployment.portal.toLowerCase()))
    .map(({ portal, label }) => ({ portal, label }));
  return [...remembered.map(({ portal, label }) => ({ portal, label })), ...added];
}

async function initializeEventState(
  args: { client: PublicClient; manifest: DeploymentManifest; store: EventStateStore },
  state: L1EventStats,
  finalizedBlock: bigint,
): Promise<L1EventStats> {
  const registrationControllers = await readRegistrationControllers(args.client, args.manifest, finalizedBlock);
  const initialized = { ...state, lastFinalizedBlock: finalizedBlock, registrationControllers };
  await args.store.save(initialized);
  return initialized;
}

async function scanEventRange(
  client: PublicClient,
  manifest: DeploymentManifest,
  args: { state: L1EventStats; range: BlockRange },
): Promise<L1EventStats> {
  const { controllers, updateCount } = await updateRegistrationControllers(client, manifest, {
    existing: args.state.registrationControllers,
    range: args.range,
  });
  const portals = watchedPortals(manifest, args.state.knownPortals).map(entry => entry.portal);
  const [portal, registration, protocolEvents] = await Promise.all([
    scanPortalEvents(client, portals, args.range),
    scanRegistrationEvents(client, controllers, args.range),
    scanProtocolEvents(client, manifest, { portals, range: args.range }),
  ]);
  return {
    ...emptyEventState(),
    ...portal,
    ...registration,
    registrationControllers: controllers,
    knownPortals: args.state.knownPortals,
    protocolEvents: {
      ...protocolEvents,
      ['registry_admin_changed']: protocolEvents['registry_admin_changed'] + updateCount,
    },
  };
}

interface BlockRange {
  fromBlock: bigint;
  toBlock: bigint;
}

async function scanPortalEvents(client: PublicClient, portals: Address[], range: BlockRange) {
  const [deposits, exits, tips] = await Promise.all([
    client.getLogs({ address: portals, event: DEPOSIT_EVENT, ...range, strict: true }),
    client.getLogs({ address: portals, event: WITHDRAWAL_OR_REFUND_EVENT, ...range, strict: true }),
    client.getLogs({ address: portals, event: TIP_RELEASED_EVENT, ...range, strict: true }),
  ]);
  const withdrawals = exits.filter(log => log.args.flow === WITHDRAWAL_FLOW);
  const refunds = exits.filter(log => log.args.flow !== WITHDRAWAL_FLOW);
  return {
    depositCount: BigInt(deposits.length),
    depositVolume: sum(deposits.map(log => log.args.amount)),
    withdrawalCount: BigInt(withdrawals.length),
    withdrawalVolume: sum(withdrawals.map(log => log.args.executionAmount)),
    refundCount: BigInt(refunds.length),
    refundVolume: sum(refunds.map(log => log.args.executionAmount)),
    tipReleasedCount: BigInt(tips.length),
    tipReleasedVolume: sum(tips.map(log => log.args.amount)),
  };
}

async function scanRegistrationEvents(client: PublicClient, controllers: Address[], range: BlockRange) {
  if (controllers.length === 0) {
    return {};
  }
  const registrations = await client.getLogs({
    address: controllers,
    event: TERMS_APPLIED_EVENT,
    ...range,
    strict: true,
  });
  return {
    registrationCount: BigInt(registrations.length),
    registrationFees: sum(registrations.map(log => log.args.fee)),
  };
}

async function updateRegistrationControllers(
  client: PublicClient,
  manifest: DeploymentManifest,
  args: { existing: Address[]; range: BlockRange },
): Promise<{ controllers: Address[]; updateCount: number }> {
  const updates = await client.getLogs({
    address: distinctAddresses(manifest, 'nameRegistry'),
    event: CONTROLLER_UPDATED_EVENT,
    ...args.range,
    strict: true,
  });
  const controllers = new Set(args.existing.map(getAddress));
  for (const update of updates) {
    if (update.args.oldController !== ZERO_ADDRESS) {
      controllers.add(getAddress(update.args.oldController));
    }
    if (update.args.newController !== ZERO_ADDRESS) {
      controllers.add(getAddress(update.args.newController));
    }
  }
  return { controllers: [...controllers].sort(), updateCount: updates.length };
}

async function readRegistrationControllers(
  client: PublicClient,
  manifest: DeploymentManifest,
  blockNumber: bigint,
): Promise<Address[]> {
  const controllers = await Promise.all(
    distinctAddresses(manifest, 'nameRegistry').map(registry =>
      client.readContract({
        address: registry,
        abi: REGISTRY_ABI,
        functionName: 'registrationController',
        blockNumber,
      }),
    ),
  );
  const known = new Set(controllers.map(getAddress));
  known.delete(ZERO_ADDRESS);
  return [...known].sort();
}

async function readFinalizedBlock(client: PublicClient): Promise<{ number: bigint; timestamp: bigint }> {
  const block = await client.getBlock({ blockTag: 'finalized' });
  if (block.number === undefined || block.number === null) {
    throw new Error('finalized L1 block has no number');
  }
  return { number: block.number, timestamp: block.timestamp };
}

function addDelta(state: L1EventStats, delta: L1EventStats, lastFinalizedBlock: bigint): L1EventStats {
  return {
    lastFinalizedBlock,
    depositCount: state.depositCount + delta.depositCount,
    depositVolume: state.depositVolume + delta.depositVolume,
    withdrawalCount: state.withdrawalCount + delta.withdrawalCount,
    withdrawalVolume: state.withdrawalVolume + delta.withdrawalVolume,
    refundCount: state.refundCount + delta.refundCount,
    refundVolume: state.refundVolume + delta.refundVolume,
    registrationCount: state.registrationCount + delta.registrationCount,
    registrationFees: state.registrationFees + delta.registrationFees,
    tipReleasedCount: state.tipReleasedCount + delta.tipReleasedCount,
    tipReleasedVolume: state.tipReleasedVolume + delta.tipReleasedVolume,
    registrationControllers: delta.registrationControllers,
    knownPortals: state.knownPortals,
    provenCheckpoints: state.provenCheckpoints,
    ...(state.fpcLastFundedAt !== undefined ? { fpcLastFundedAt: state.fpcLastFundedAt } : {}),
    ...(delta.protocolEvents ? { protocolEvents: delta.protocolEvents } : {}),
  };
}

export function parseEventState(value: string): L1EventStats {
  const parsed = JSON.parse(value) as Record<string, unknown>;
  if (parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw new Error(`unsupported L1 observer state schema: ${String(parsed.schemaVersion)}`);
  }
  return {
    lastFinalizedBlock: optionalBigInt(parsed.lastFinalizedBlock, 'lastFinalizedBlock'),
    depositCount: stateBigInt(parsed, 'depositCount'),
    depositVolume: stateBigInt(parsed, 'depositVolume'),
    withdrawalCount: stateBigInt(parsed, 'withdrawalCount'),
    withdrawalVolume: stateBigInt(parsed, 'withdrawalVolume'),
    refundCount: stateBigInt(parsed, 'refundCount'),
    refundVolume: stateBigInt(parsed, 'refundVolume'),
    registrationCount: stateBigInt(parsed, 'registrationCount'),
    registrationFees: stateBigInt(parsed, 'registrationFees'),
    tipReleasedCount: stateBigInt(parsed, 'tipReleasedCount'),
    tipReleasedVolume: stateBigInt(parsed, 'tipReleasedVolume'),
    registrationControllers: stateAddresses(parsed.registrationControllers),
    knownPortals: statePortals(parsed.knownPortals),
    provenCheckpoints: stateCheckpoints(parsed.provenCheckpoints),
    ...(parsed.fpcLastFundedAt !== undefined
      ? { fpcLastFundedAt: optionalBigInt(parsed.fpcLastFundedAt, 'fpcLastFundedAt') }
      : {}),
  };
}

function serializeEventState(state: L1EventStats): string {
  return JSON.stringify({
    schemaVersion: STATE_SCHEMA_VERSION,
    lastFinalizedBlock: state.lastFinalizedBlock?.toString(),
    depositCount: state.depositCount.toString(),
    depositVolume: state.depositVolume.toString(),
    withdrawalCount: state.withdrawalCount.toString(),
    withdrawalVolume: state.withdrawalVolume.toString(),
    refundCount: state.refundCount.toString(),
    refundVolume: state.refundVolume.toString(),
    registrationCount: state.registrationCount.toString(),
    registrationFees: state.registrationFees.toString(),
    tipReleasedCount: state.tipReleasedCount.toString(),
    tipReleasedVolume: state.tipReleasedVolume.toString(),
    registrationControllers: state.registrationControllers,
    knownPortals: state.knownPortals,
    provenCheckpoints: state.provenCheckpoints.map(checkpoint => ({
      rollup: checkpoint.rollup,
      number: checkpoint.number.toString(),
      changedAt: checkpoint.changedAt.toString(),
    })),
    fpcLastFundedAt: state.fpcLastFundedAt?.toString(),
  });
}

function emptyEventState(): L1EventStats {
  return {
    depositCount: 0n,
    depositVolume: 0n,
    withdrawalCount: 0n,
    withdrawalVolume: 0n,
    refundCount: 0n,
    refundVolume: 0n,
    registrationCount: 0n,
    registrationFees: 0n,
    tipReleasedCount: 0n,
    tipReleasedVolume: 0n,
    registrationControllers: [],
    knownPortals: [],
    provenCheckpoints: [],
  };
}

function stateBigInt(state: Record<string, unknown>, name: string): bigint {
  return optionalBigInt(state[name], name) ?? 0n;
}

function optionalBigInt(value: unknown, name: string): bigint | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) {
    throw new Error(`invalid L1 observer state field ${name}`);
  }
  return BigInt(value);
}

function stateAddresses(value: unknown): Address[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some(address => typeof address !== 'string')) {
    throw new Error('invalid L1 observer state registrationControllers');
  }
  return value.map(address => getAddress(address as string));
}

function statePortals(value: unknown): WatchedPortal[] {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.some(
      entry =>
        typeof entry !== 'object' ||
        entry === null ||
        typeof entry.portal !== 'string' ||
        typeof entry.label !== 'string',
    )
  ) {
    throw new Error('invalid L1 observer state knownPortals');
  }
  return value.map(entry => ({ portal: getAddress(entry.portal as string), label: entry.label as string }));
}

function stateCheckpoints(value: unknown): ProvenCheckpoint[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('invalid L1 observer state provenCheckpoints');
  }
  return value.map(entry => {
    const record = entry as Record<string, unknown>;
    if (typeof record.rollup !== 'string') {
      throw new Error('invalid L1 observer state provenCheckpoints');
    }
    return {
      rollup: getAddress(record.rollup),
      number: optionalBigInt(record.number, 'provenCheckpoints.number') ?? 0n,
      changedAt: optionalBigInt(record.changedAt, 'provenCheckpoints.changedAt') ?? 0n,
    };
  });
}

function sum(values: bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
