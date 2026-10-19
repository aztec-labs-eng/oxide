import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { type Address, type PublicClient, getAddress, parseAbi, parseAbiItem } from 'viem';

import {
  type DeploymentManifest,
  type PortalTokens,
  defaultToken,
  distinctAddresses,
  portalToken,
} from './deployment_manifest.js';

const STATE_SCHEMA_VERSION = 2;
const MAX_BLOCKS_PER_RUN = 2_000n;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

const REGISTRY_ABI = parseAbi(['function registrationController() view returns (address)']);
const CONTROLLER_ABI = parseAbi(['function REGISTRATION_FEE() view returns (uint256)']);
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
const NAME_CLAIMED_EVENT = parseAbiItem(
  'event NameClaimed(address indexed owner, bytes32 indexed nameHash, uint256 nonce, uint256 deadline, bytes signature)',
);
const NAME_CHANGED_EVENT = parseAbiItem(
  'event NameChanged(address indexed owner, bytes32 indexed oldNameHash, bytes32 indexed newNameHash)',
);

export interface L1TokenEventVolumes {
  deposit: bigint;
  withdrawal: bigint;
  refund: bigint;
  tipReleased: bigint;
}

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
  tokenVolumes: Record<string, L1TokenEventVolumes>;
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
  portalTokens?: PortalTokens;
}): Promise<L1EventStats> {
  const [state, finalizedBlock] = await Promise.all([args.store.load(), readFinalizedBlock(args.client)]);
  const tokens =
    args.portalTokens ?? new Map(args.manifest.deployments.map(deployment => [deployment.portal, deployment.token]));
  if (state.lastFinalizedBlock === undefined) {
    return initializeEventState(args, state, finalizedBlock);
  }
  if (state.lastFinalizedBlock >= finalizedBlock) {
    return state;
  }
  const toBlock = min(state.lastFinalizedBlock + MAX_BLOCKS_PER_RUN, finalizedBlock);
  const delta = await scanEventRange(args.client, {
    manifest: args.manifest,
    portalTokens: tokens,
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
  const registrationControllers = await readRegistrationControllers(args.client, args.manifest, finalizedBlock);
  const initialized = { ...state, lastFinalizedBlock: finalizedBlock, registrationControllers };
  await args.store.save(initialized);
  return initialized;
}

async function scanEventRange(
  client: PublicClient,
  args: {
    manifest: DeploymentManifest;
    portalTokens: PortalTokens;
    state: L1EventStats;
    range: BlockRange;
  },
): Promise<L1EventStats> {
  const { manifest, portalTokens, state, range } = args;
  const { controllers, updates } = await updateRegistrationControllers(client, manifest, {
    existing: state.registrationControllers,
    range,
  });
  const [portal, registration] = await Promise.all([
    scanPortalEventsByToken(client, { manifest, portalTokens, range }),
    scanRegistrationEvents(client, { manifest, controllers, updates, range }),
  ]);
  const delta = emptyEventState();
  const feeToken = defaultToken(manifest);
  for (const entry of portal) {
    delta.depositCount += entry.depositCount;
    delta.withdrawalCount += entry.withdrawalCount;
    delta.refundCount += entry.refundCount;
    delta.tipReleasedCount += entry.tipReleasedCount;
    addTokenVolumes(delta, {
      token: entry.token,
      defaultToken: feeToken,
      delta: {
        deposit: entry.depositVolume,
        withdrawal: entry.withdrawalVolume,
        refund: entry.refundVolume,
        tipReleased: entry.tipReleasedVolume,
      },
    });
  }
  Object.assign(delta, registration);
  delta.registrationControllers = controllers;
  return delta;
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

interface LogPosition {
  blockNumber: bigint;
  logIndex: number;
}

interface ControllerUpdate extends LogPosition {
  registry: Address;
  oldController: Address;
  newController: Address;
}

async function scanRegistrationEvents(
  client: PublicClient,
  args: { manifest: DeploymentManifest; controllers: Address[]; updates: ControllerUpdate[]; range: BlockRange },
) {
  const { controllers, updates, range } = args;
  const registries = distinctAddresses(args.manifest, 'nameRegistry');
  if (registries.length === 0) {
    return {};
  }
  const [claims, changes, terms] = await Promise.all([
    client.getLogs({ address: registries, event: NAME_CLAIMED_EVENT, ...range, strict: true }),
    client.getLogs({ address: registries, event: NAME_CHANGED_EVENT, ...range, strict: true }),
    controllers.length === 0
      ? []
      : client.getLogs({ address: controllers, event: TERMS_APPLIED_EVENT, ...range, strict: true }),
  ]);
  const changed = new Set(changes.map(log => nameKey(log.args.owner, log.args.newNameHash)));
  const signedFees = new Map(terms.map(log => [nameKey(log.args.owner, log.args.nameHash), log.args.fee]));
  const registrations = claims.filter(log => !changed.has(nameKey(log.args.owner, log.args.nameHash)));
  const fees = await registrationFees(client, { registrations, signedFees, updates, blockNumber: range.toBlock });
  return {
    registrationCount: BigInt(registrations.length),
    registrationFees: sum(fees),
  };
}

interface RegistrationLog {
  address: Address;
  blockNumber: bigint | null;
  logIndex: number | null;
  args: { owner: Address; nameHash: string };
}

function registrationFees(
  client: PublicClient,
  args: {
    registrations: RegistrationLog[];
    signedFees: Map<string, bigint>;
    updates: ControllerUpdate[];
    blockNumber: bigint;
  },
): Promise<bigint[]> {
  const { registrations, signedFees, updates, blockNumber } = args;
  const defaultFee = defaultFeeReader(client, blockNumber);
  return Promise.all(
    registrations.map(async log => {
      const signedFee = signedFees.get(nameKey(log.args.owner, log.args.nameHash));
      if (signedFee !== undefined) {
        return signedFee;
      }
      const controller = await controllerAt(client, {
        registry: getAddress(log.address),
        position: logPosition(log),
        updates,
        blockNumber,
      });
      return defaultFee(controller);
    }),
  );
}

function defaultFeeReader(client: PublicClient, blockNumber: bigint): (controller: Address) => Promise<bigint> {
  const fees = new Map<Address, Promise<bigint>>();
  return controller => {
    let fee = fees.get(controller);
    if (!fee) {
      fee = client.readContract({
        address: controller,
        abi: CONTROLLER_ABI,
        functionName: 'REGISTRATION_FEE',
        blockNumber,
      });
      fees.set(controller, fee);
    }
    return fee;
  };
}

async function controllerAt(
  client: PublicClient,
  args: { registry: Address; position: LogPosition; updates: ControllerUpdate[]; blockNumber: bigint },
): Promise<Address> {
  const updates = args.updates.filter(update => update.registry === args.registry);
  const before = updates.filter(update => isBefore(update, args.position)).at(-1);
  if (before) {
    return before.newController;
  }
  const after = updates.find(update => !isBefore(update, args.position));
  if (after) {
    return after.oldController;
  }
  return getAddress(
    await client.readContract({
      address: args.registry,
      abi: REGISTRY_ABI,
      functionName: 'registrationController',
      blockNumber: args.blockNumber,
    }),
  );
}

async function updateRegistrationControllers(
  client: PublicClient,
  manifest: DeploymentManifest,
  args: { existing: Address[]; range: BlockRange },
): Promise<{ controllers: Address[]; updates: ControllerUpdate[] }> {
  const registries = distinctAddresses(manifest, 'nameRegistry');
  if (registries.length === 0) {
    return { controllers: [...new Set(args.existing.map(getAddress))].sort(), updates: [] };
  }
  const logs = await client.getLogs({
    address: registries,
    event: CONTROLLER_UPDATED_EVENT,
    ...args.range,
    strict: true,
  });
  const updates = logs
    .map(log => ({
      ...logPosition(log),
      registry: getAddress(log.address),
      oldController: getAddress(log.args.oldController),
      newController: getAddress(log.args.newController),
    }))
    .sort((a, b) => (isBefore(a, b) ? -1 : 1));
  const controllers = new Set(args.existing.map(getAddress));
  for (const update of updates) {
    controllers.add(update.oldController);
    controllers.add(update.newController);
  }
  controllers.delete(ZERO_ADDRESS);
  return { controllers: [...controllers].sort(), updates };
}

function logPosition(log: { blockNumber: bigint | null; logIndex: number | null }): LogPosition {
  if (log.blockNumber === null || log.logIndex === null) {
    throw new Error('finalized L1 log has no position');
  }
  return { blockNumber: log.blockNumber, logIndex: log.logIndex };
}

function isBefore(a: LogPosition, b: LogPosition): boolean {
  return a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.logIndex < b.logIndex);
}

function nameKey(owner: Address, nameHash: string): string {
  return `${getAddress(owner)}:${nameHash.toLowerCase()}`;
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

async function readFinalizedBlock(client: PublicClient): Promise<bigint> {
  const block = await client.getBlock({ blockTag: 'finalized' });
  if (block.number === undefined) {
    throw new Error('finalized L1 block has no number');
  }
  return block.number;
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
    tokenVolumes: mergeTokenVolumes(state.tokenVolumes, delta.tokenVolumes),
  };
}

export function parseEventState(value: string): L1EventStats {
  const parsed = JSON.parse(value) as Record<string, unknown>;
  if (parsed.schemaVersion !== 1 && parsed.schemaVersion !== STATE_SCHEMA_VERSION) {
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
    tokenVolumes: parsed.schemaVersion === 1 ? {} : stateTokenVolumes(parsed.tokenVolumes),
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
    tokenVolumes: serializeTokenVolumes(state.tokenVolumes),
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
    tokenVolumes: {},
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

function scanPortalEventsByToken(
  client: PublicClient,
  args: {
    manifest: DeploymentManifest;
    portalTokens: PortalTokens;
    range: BlockRange;
  },
) {
  const { manifest, portalTokens, range } = args;
  const groups = new Map<Address, Address[]>();
  for (const deployment of manifest.deployments) {
    const token = portalToken(portalTokens, deployment.portal);
    groups.set(token, [...(groups.get(token) ?? []), deployment.portal]);
  }
  return Promise.all(
    [...groups].map(async ([token, portals]) => ({ token, ...(await scanPortalEvents(client, portals, range)) })),
  );
}

function addTokenVolumes(
  stats: L1EventStats,
  args: {
    token: Address;
    defaultToken: Address;
    delta: Partial<L1TokenEventVolumes>;
  },
): void {
  const { token, defaultToken, delta } = args;
  if (token === defaultToken) {
    stats.depositVolume += delta.deposit ?? 0n;
    stats.withdrawalVolume += delta.withdrawal ?? 0n;
    stats.refundVolume += delta.refund ?? 0n;
    stats.tipReleasedVolume += delta.tipReleased ?? 0n;
    return;
  }
  const current = stats.tokenVolumes[token] ?? emptyTokenVolumes();
  stats.tokenVolumes[token] = {
    deposit: current.deposit + (delta.deposit ?? 0n),
    withdrawal: current.withdrawal + (delta.withdrawal ?? 0n),
    refund: current.refund + (delta.refund ?? 0n),
    tipReleased: current.tipReleased + (delta.tipReleased ?? 0n),
  };
}

function mergeTokenVolumes(
  left: Record<string, L1TokenEventVolumes>,
  right: Record<string, L1TokenEventVolumes>,
): Record<string, L1TokenEventVolumes> {
  const merged = Object.fromEntries(Object.entries(left).map(([token, volumes]) => [token, { ...volumes }]));
  for (const [token, volumes] of Object.entries(right)) {
    const current = merged[token] ?? emptyTokenVolumes();
    merged[token] = {
      deposit: current.deposit + volumes.deposit,
      withdrawal: current.withdrawal + volumes.withdrawal,
      refund: current.refund + volumes.refund,
      tipReleased: current.tipReleased + volumes.tipReleased,
    };
  }
  return merged;
}

function stateTokenVolumes(value: unknown): Record<string, L1TokenEventVolumes> {
  if (!isRecord(value)) {
    throw new Error('invalid L1 observer state tokenVolumes');
  }
  return Object.fromEntries(
    Object.entries(value).map(([rawToken, rawVolumes]) => {
      if (!isRecord(rawVolumes)) {
        throw new Error(`invalid L1 observer state tokenVolumes.${rawToken}`);
      }
      const token = getAddress(rawToken);
      return [
        token,
        {
          deposit: stateBigInt(rawVolumes, 'deposit'),
          withdrawal: stateBigInt(rawVolumes, 'withdrawal'),
          refund: stateBigInt(rawVolumes, 'refund'),
          tipReleased: stateBigInt(rawVolumes, 'tipReleased'),
        },
      ];
    }),
  );
}

function serializeTokenVolumes(volumes: Record<string, L1TokenEventVolumes>): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(volumes).map(([token, value]) => [
      token,
      {
        deposit: value.deposit.toString(),
        withdrawal: value.withdrawal.toString(),
        refund: value.refund.toString(),
        tipReleased: value.tipReleased.toString(),
      },
    ]),
  );
}

function emptyTokenVolumes(): L1TokenEventVolumes {
  return { deposit: 0n, withdrawal: 0n, refund: 0n, tipReleased: 0n };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
