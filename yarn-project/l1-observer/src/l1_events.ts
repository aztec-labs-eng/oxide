import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
  type PublicClient,
  erc20Abi,
  getAddress,
  parseAbi,
  parseAbiItem,
} from 'viem';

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
const DEPOSIT_EVENT = parseAbiItem(
  'event Deposit(bytes32 indexed recipientCommitment, uint256 amount, bytes32 key, uint256 index)',
);
const WITHDRAWAL_OR_REFUND_EVENT = parseAbiItem(
  'event WithdrawalOrRefund(uint8 indexed flow, bytes32 indexed nullifier, address indexed executor, uint256 executionAmount)',
);
const WITHDRAWAL_FLOW = 0;
const TIP_RELEASED_EVENT = parseAbiItem('event TipReleased(address indexed to, uint256 amount)');
const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');
const FPC_FUNDING_ABI = parseAbi([
  'function FPC_FUNDER() view returns (address)',
  'function FPC_FUNDING_CUT() view returns (uint256)',
]);
const CONTROLLER_UPDATED_EVENT = parseAbiItem(
  'event RegistrationControllerUpdated(address indexed oldController, address indexed newController)',
);
const TERMS_APPLIED_EVENT = parseAbiItem(
  'event TermsApplied(address indexed owner, bytes32 indexed nameHash, uint256 fee, uint256 minDeposit, uint256 nonce, uint256 deadline)',
);

export interface L1TokenEventVolumes {
  deposit: bigint;
  withdrawal: bigint;
  refund: bigint;
  tipReleased: bigint;
}

export interface EscrowUnexplained {
  label: string;
  token: Address;
  amount: bigint;
}

export interface ClaimedWithdrawal {
  portal: Address;
  id: Hex;
}

export interface DeferredClaim extends ClaimedWithdrawal {
  attempts: number;
}

export type EventScanEnd = 'none' | 'capped' | 'finalized';

interface FpcFunding {
  funder: Address;
  cut: bigint;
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
  escrowBalances: Record<string, bigint>;
  escrowUnexplained: EscrowUnexplained[];
  claimedWithdrawals: ClaimedWithdrawal[];
  deferredClaims: DeferredClaim[];
  scanned: EventScanEnd;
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
        Tier: 'Intelligent-Tiering',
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
    return initializeEventState({ ...args, portalTokens: tokens }, state, finalizedBlock);
  }
  if (state.lastFinalizedBlock >= finalizedBlock) {
    return state;
  }
  const toBlock = min(state.lastFinalizedBlock + MAX_BLOCKS_PER_RUN, finalizedBlock);
  const reconcile = toBlock === finalizedBlock;
  const fpc = reconcile ? await readFpcFundings(args.client, [...tokens.keys()], toBlock) : new Map();
  const scan = { manifest: args.manifest, portalTokens: tokens, state, fpc };
  const { delta, flows } = await scanEventRange(args.client, {
    ...scan,
    range: { fromBlock: state.lastFinalizedBlock + 1n, toBlock },
  });
  if (reconcile) {
    delta.escrowBalances = await readEscrowBalances(args.client, tokens, toBlock);
    delta.escrowUnexplained = reconcileEscrows(scan, { after: delta.escrowBalances, flows });
  }
  delta.scanned = reconcile ? 'finalized' : 'capped';
  return addDelta(state, delta, toBlock);
}

async function initializeEventState(
  args: { client: PublicClient; manifest: DeploymentManifest; portalTokens: PortalTokens },
  state: L1EventStats,
  finalizedBlock: bigint,
): Promise<L1EventStats> {
  const [registrationControllers, escrowBalances] = await Promise.all([
    readRegistrationControllers(args.client, args.manifest, finalizedBlock),
    readEscrowBalances(args.client, args.portalTokens, finalizedBlock),
  ]);
  return {
    ...state,
    lastFinalizedBlock: finalizedBlock,
    registrationControllers,
    escrowBalances,
    scanned: 'finalized',
  };
}

interface EventScan {
  manifest: DeploymentManifest;
  portalTokens: PortalTokens;
  state: L1EventStats;
  fpc: Map<Address, FpcFunding>;
  range: BlockRange;
}

async function scanEventRange(
  client: PublicClient,
  args: EventScan,
): Promise<{ delta: L1EventStats; flows: Record<string, bigint> }> {
  const { manifest, portalTokens, state, fpc, range } = args;
  const controllers = await updateRegistrationControllers(client, manifest, {
    existing: state.registrationControllers,
    range,
  });
  const [portal, registration] = await Promise.all([
    scanPortalEventsByToken(client, { manifest, portalTokens, fpc, range }),
    scanRegistrationEvents(client, controllers, range),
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
  delta.claimedWithdrawals = portal.flatMap(entry => entry.claimedWithdrawals);
  return { delta, flows: Object.assign({}, ...portal.map(entry => entry.escrowFlows)) };
}

async function readEscrowBalances(
  client: PublicClient,
  portalTokens: PortalTokens,
  blockNumber: bigint,
): Promise<Record<string, bigint>> {
  const portals = [...portalTokens.keys()];
  const balances = await Promise.all(
    portals.map(portal =>
      client.readContract({
        address: portalTokens.get(portal)!,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [portal],
        blockNumber,
      }),
    ),
  );
  return Object.fromEntries(portals.map((portal, index) => [portal, balances[index]]));
}

function reconcileEscrows(
  scan: { manifest: DeploymentManifest; portalTokens: PortalTokens; state: L1EventStats },
  args: { after: Record<string, bigint>; flows: Record<string, bigint> },
): EscrowUnexplained[] {
  const totals = new Map<string, EscrowUnexplained>();
  for (const { portal, label } of scan.manifest.deployments) {
    const before = scan.state.escrowBalances[portal];
    const after = args.after[portal];
    if (before === undefined || after === undefined) {
      continue;
    }
    const token = portalToken(scan.portalTokens, portal);
    const key = `${label}/${token}`;
    const total = totals.get(key) ?? { label, token, amount: 0n };
    total.amount += after - before - (args.flows[portal] ?? 0n);
    totals.set(key, total);
  }
  return [...totals.values()];
}

interface BlockRange {
  fromBlock: bigint;
  toBlock: bigint;
}

interface PortalScan {
  token: Address;
  portals: Address[];
  fpc: Map<Address, FpcFunding>;
  range: BlockRange;
}

async function scanPortalEvents(client: PublicClient, scan: PortalScan) {
  const { portals, fpc, range } = scan;
  const [deposits, exits, tips, fpcCuts] = await Promise.all([
    client.getLogs({ address: portals, event: DEPOSIT_EVENT, ...range, strict: true }),
    client.getLogs({ address: portals, event: WITHDRAWAL_OR_REFUND_EVENT, ...range, strict: true }),
    client.getLogs({ address: portals, event: TIP_RELEASED_EVENT, ...range, strict: true }),
    readFpcCuts(client, scan),
  ]);
  const withdrawals = exits.filter(log => log.args.flow === WITHDRAWAL_FLOW);
  const refunds = exits.filter(log => log.args.flow !== WITHDRAWAL_FLOW);
  const escrowFlows: Record<string, bigint> = {};
  const flow = (address: Address, amount: bigint) => {
    escrowFlows[getAddress(address)] = (escrowFlows[getAddress(address)] ?? 0n) + amount;
  };
  deposits.forEach(log => flow(log.address, log.args.amount + (fpc.get(getAddress(log.address))?.cut ?? 0n)));
  exits.forEach(log => flow(log.address, -log.args.executionAmount));
  tips.forEach(log => flow(log.address, -log.args.amount));
  fpcCuts.forEach(log => flow(log.args.from, -log.args.value));
  return {
    escrowFlows,
    claimedWithdrawals: withdrawals.map(log => ({ portal: getAddress(log.address), id: log.args.nullifier })),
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

async function readFpcCuts(client: PublicClient, scan: PortalScan) {
  const funded = scan.portals.flatMap(portal => {
    const funding = scan.fpc.get(getAddress(portal));
    return funding ? [{ from: portal, to: funding.funder }] : [];
  });
  const logs = await Promise.all(
    funded.map(args =>
      client.getLogs({ address: scan.token, event: TRANSFER_EVENT, args, ...scan.range, strict: true }),
    ),
  );
  return logs.flat();
}

async function readFpcFundings(
  client: PublicClient,
  portals: Address[],
  blockNumber: bigint,
): Promise<Map<Address, FpcFunding>> {
  const read = (address: Address) => {
    const call = { address, abi: FPC_FUNDING_ABI, blockNumber } as const;
    return Promise.all([
      client.readContract({ ...call, functionName: 'FPC_FUNDER' }),
      client.readContract({ ...call, functionName: 'FPC_FUNDING_CUT' }),
    ]).then(
      ([funder, cut]) => [[getAddress(address), { funder, cut }] as const],
      error => {
        if (hasNoFpcFunder(error)) {
          return [];
        }
        throw error;
      },
    );
  };
  return new Map((await Promise.all(portals.map(read))).flat());
}

function hasNoFpcFunder(error: unknown): boolean {
  const noFunction = (cause: unknown) =>
    cause instanceof ContractFunctionZeroDataError || cause instanceof ContractFunctionRevertedError;
  return error instanceof BaseError && error.walk(noFunction) !== null;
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
  const registries = distinctAddresses(manifest, 'nameRegistry');
  if (registries.length === 0) {
    return [...new Set(args.existing.map(getAddress))].sort();
  }
  const updates = await client.getLogs({
    address: registries,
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
    escrowBalances: delta.escrowBalances,
    escrowUnexplained: delta.escrowUnexplained,
    claimedWithdrawals: delta.claimedWithdrawals,
    deferredClaims: state.deferredClaims,
    scanned: delta.scanned,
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
    escrowBalances: stateBalances(parsed.escrowBalances),
    escrowUnexplained: [],
    claimedWithdrawals: [],
    deferredClaims: stateDeferredClaims(parsed.deferredClaims),
    scanned: 'none',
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
    escrowBalances: Object.fromEntries(
      Object.entries(state.escrowBalances).map(([portal, balance]) => [portal, balance.toString()]),
    ),
    deferredClaims: state.deferredClaims,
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
    escrowBalances: {},
    escrowUnexplained: [],
    claimedWithdrawals: [],
    deferredClaims: [],
    scanned: 'none',
  };
}

function stateDeferredClaims(value: unknown): DeferredClaim[] {
  if (value === undefined) {
    return [];
  }
  const valid = (claim: unknown) =>
    isRecord(claim) &&
    typeof claim.portal === 'string' &&
    typeof claim.id === 'string' &&
    /^0x[0-9a-fA-F]+$/.test(claim.id) &&
    Number.isInteger(claim.attempts);
  if (!Array.isArray(value) || !value.every(valid)) {
    throw new Error('invalid L1 observer state deferredClaims');
  }
  return value.map(claim => ({ portal: getAddress(claim.portal), id: claim.id, attempts: claim.attempts }));
}

function stateBalances(value: unknown): Record<string, bigint> {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    throw new Error('invalid L1 observer state escrowBalances');
  }
  return Object.fromEntries(Object.keys(value).map(portal => [getAddress(portal), stateBigInt(value, portal)]));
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
    fpc: Map<Address, FpcFunding>;
    range: BlockRange;
  },
) {
  const { manifest, portalTokens, fpc, range } = args;
  const groups = new Map<Address, Address[]>();
  for (const deployment of manifest.deployments) {
    const token = portalToken(portalTokens, deployment.portal);
    groups.set(token, [...(groups.get(token) ?? []), deployment.portal]);
  }
  return Promise.all(
    [...groups].map(async ([token, portals]) => ({
      token,
      ...(await scanPortalEvents(client, { token, portals, fpc, range })),
    })),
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
