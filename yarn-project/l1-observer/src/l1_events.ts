import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { type Address, type PublicClient, getAddress, parseAbi, parseAbiItem } from 'viem';

import type { DeploymentManifest } from './l1_stats.js';

const STATE_SCHEMA_VERSION = 1;
const MAX_BLOCKS_PER_RUN = 2_000n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const REGISTRY_ABI = parseAbi(['function registrationController() view returns (address)']);
const DEPOSIT_EVENT = parseAbiItem(
  'event Deposit(bytes32 indexed recipientCommitment, uint256 amount, bytes32 key, uint256 index)',
);
const WITHDRAWAL_EVENT = parseAbiItem('event WithdrawFromAztec(address indexed recipient, uint256 amount)');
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
  registrationCount: bigint;
  registrationFees: bigint;
  tipReleasedCount: bigint;
  tipReleasedVolume: bigint;
  registrationControllers: Address[];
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
  const [state, finalizedBlock] = await Promise.all([args.store.load(), readFinalizedBlock(args.client)]);
  if (state.lastFinalizedBlock === undefined) {
    return initializeEventState(args, state, finalizedBlock);
  }
  if (state.lastFinalizedBlock >= finalizedBlock) {
    return state;
  }
  const toBlock = min(state.lastFinalizedBlock + MAX_BLOCKS_PER_RUN, finalizedBlock);
  const delta = await scanEventRange(args.client, args.manifest, {
    state,
    range: { fromBlock: state.lastFinalizedBlock + 1n, toBlock },
  });
  const updated = addDelta(state, delta, toBlock);
  await args.store.save(updated);
  return updated;
}

async function initializeEventState(
  args: { client: PublicClient; manifest: DeploymentManifest; store: EventStateStore },
  state: L1EventStats,
  finalizedBlock: bigint,
): Promise<L1EventStats> {
  const controller = await readRegistrationController(args.client, args.manifest, finalizedBlock);
  const initialized = {
    ...state,
    lastFinalizedBlock: finalizedBlock,
    registrationControllers: controller === ZERO_ADDRESS ? [] : [controller],
  };
  await args.store.save(initialized);
  return initialized;
}

async function scanEventRange(
  client: PublicClient,
  manifest: DeploymentManifest,
  args: { state: L1EventStats; range: BlockRange },
): Promise<L1EventStats> {
  const controllers = await updateRegistrationControllers(client, manifest, {
    existing: args.state.registrationControllers,
    range: args.range,
  });
  const [portal, registration] = await Promise.all([
    scanPortalEvents(client, portalAddresses(manifest), args.range),
    scanRegistrationEvents(client, controllers, args.range),
  ]);
  return { ...emptyEventState(), ...portal, ...registration, registrationControllers: controllers };
}

interface BlockRange {
  fromBlock: bigint;
  toBlock: bigint;
}

async function scanPortalEvents(client: PublicClient, portals: Address[], range: BlockRange) {
  if (portals.length === 0) {
    return {};
  }
  const [deposits, withdrawals, tips] = await Promise.all([
    client.getLogs({ address: portals, event: DEPOSIT_EVENT, ...range, strict: true }),
    client.getLogs({ address: portals, event: WITHDRAWAL_EVENT, ...range, strict: true }),
    client.getLogs({ address: portals, event: TIP_RELEASED_EVENT, ...range, strict: true }),
  ]);
  return {
    depositCount: BigInt(deposits.length),
    depositVolume: sum(deposits.map(log => log.args.amount)),
    withdrawalCount: BigInt(withdrawals.length),
    withdrawalVolume: sum(withdrawals.map(log => log.args.amount)),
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
): Promise<Address[]> {
  const registry = getAddress(manifest.shared.accountRegistry);
  const updates = await client.getLogs({
    address: registry,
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
  return [...controllers].sort();
}

async function readRegistrationController(
  client: PublicClient,
  manifest: DeploymentManifest,
  blockNumber: bigint,
): Promise<Address> {
  return getAddress(
    await client.readContract({
      address: getAddress(manifest.shared.accountRegistry),
      abi: REGISTRY_ABI,
      functionName: 'registrationController',
      blockNumber,
    }),
  );
}

async function readFinalizedBlock(client: PublicClient): Promise<bigint> {
  const block = await client.getBlock({ blockTag: 'finalized' });
  if (block.number === undefined) {
    throw new Error('finalized L1 block has no number');
  }
  return block.number;
}

function portalAddresses(manifest: DeploymentManifest): Address[] {
  const portals = new Set<Address>();
  for (const version of Object.values(manifest.versions)) {
    portals.add(getAddress(version.current.portal));
    for (const deployment of version.history) {
      portals.add(getAddress(deployment.portal));
    }
  }
  portals.delete(ZERO_ADDRESS);
  return [...portals];
}

function addDelta(state: L1EventStats, delta: L1EventStats, lastFinalizedBlock: bigint): L1EventStats {
  return {
    lastFinalizedBlock,
    depositCount: state.depositCount + delta.depositCount,
    depositVolume: state.depositVolume + delta.depositVolume,
    withdrawalCount: state.withdrawalCount + delta.withdrawalCount,
    withdrawalVolume: state.withdrawalVolume + delta.withdrawalVolume,
    registrationCount: state.registrationCount + delta.registrationCount,
    registrationFees: state.registrationFees + delta.registrationFees,
    tipReleasedCount: state.tipReleasedCount + delta.tipReleasedCount,
    tipReleasedVolume: state.tipReleasedVolume + delta.tipReleasedVolume,
    registrationControllers: delta.registrationControllers,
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
    registrationCount: stateBigInt(parsed, 'registrationCount'),
    registrationFees: stateBigInt(parsed, 'registrationFees'),
    tipReleasedCount: stateBigInt(parsed, 'tipReleasedCount'),
    tipReleasedVolume: stateBigInt(parsed, 'tipReleasedVolume'),
    registrationControllers: stateAddresses(parsed.registrationControllers),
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
    registrationCount: state.registrationCount.toString(),
    registrationFees: state.registrationFees.toString(),
    tipReleasedCount: state.tipReleasedCount.toString(),
    tipReleasedVolume: state.tipReleasedVolume.toString(),
    registrationControllers: state.registrationControllers,
  });
}

function emptyEventState(): L1EventStats {
  return {
    depositCount: 0n,
    depositVolume: 0n,
    withdrawalCount: 0n,
    withdrawalVolume: 0n,
    registrationCount: 0n,
    registrationFees: 0n,
    tipReleasedCount: 0n,
    tipReleasedVolume: 0n,
    registrationControllers: [],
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

function sum(values: bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
