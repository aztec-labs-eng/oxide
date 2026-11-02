import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';

import type { S3Client } from '@aws-sdk/client-s3';
import { type Address, type PublicClient, erc20Abi, formatUnits, getAddress, parseAbiItem } from 'viem';

import type { CheckResult, Deadline, LabelFailure } from './checks.js';
import { type DeploymentManifest, type PortalTokens, portalToken } from './deployment_manifest.js';
import { type S3Location, S3StateStore, type StateStore } from './s3_state_store.js';

const STATE_SCHEMA_VERSION = 1;
const BLOCKS_PER_QUERY = 2_000n;

const MIGRATED_EVENT = parseAbiItem(
  'event Migrated(uint8 flow, bytes32 indexed recipientCommitment, uint256 migrated, address tipRecipient, uint256 relayerTip)',
);

export const MIGRATION_FLOWS = [
  'withdrawal',
  'frozen_notes_refund',
  'frozen_deposits_refund',
  'unprocessed_deposit_refund',
] as const;

export type MigrationFlow = (typeof MIGRATION_FLOWS)[number];

export interface ExecutorTotals {
  cursor: string;
  counts: number[];
  volumes: string[];
  tipVolume: string;
}

export interface MigrationState {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  executors: Record<string, ExecutorTotals>;
}

export type MigrationStore = StateStore<MigrationState>;

export interface TokenAmount {
  symbol: string;
  amount: number;
}

export interface FlowAmount extends TokenAmount {
  flow: MigrationFlow;
}

export interface FlowCount {
  flow: MigrationFlow;
  count: number;
}

export interface MigrationStats {
  counts?: FlowCount[];
  volumes: FlowAmount[];
  tips: TokenAmount[];
  subsidyBalances: TokenAmount[];
  sourcePortalBalances: TokenAmount[];
}

export type MigrationStatsByLabel = Map<string, MigrationStats>;

interface Source {
  label: string;
  executor: Address;
  subsidy: Address;
  asset: Address;
  payoutToken: Address;
  sourcePortal: Address;
  fromBlock?: bigint;
}

interface SourcePortalRead {
  token: Address;
  balance: bigint;
}

interface TokenMeta {
  symbol: string;
  decimals: number;
}

export function emptyMigrationState(): MigrationState {
  return { schemaVersion: STATE_SCHEMA_VERSION, executors: {} };
}

export function parseMigrationState(raw: string, where: string): MigrationState {
  const state = JSON.parse(raw) as Partial<MigrationState> | null;
  if (
    state === null ||
    typeof state !== 'object' ||
    state.schemaVersion !== STATE_SCHEMA_VERSION ||
    typeof state.executors !== 'object' ||
    state.executors === null
  ) {
    throw new Error(`${where} is not a version ${STATE_SCHEMA_VERSION} migration state`);
  }
  return state as MigrationState;
}

export class S3MigrationStore extends S3StateStore<MigrationState> {
  constructor(location: S3Location, s3: Pick<S3Client, 'send'>) {
    super(location, s3, { empty: emptyMigrationState, parse: parseMigrationState });
  }
}

export async function updateMigrations(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  portalTokens: PortalTokens;
  store: MigrationStore;
  deadline: Deadline;
}): Promise<CheckResult<MigrationStatsByLabel>> {
  const sources = sourcesOf(args.manifest, args.portalTokens);
  if (sources.length === 0) {
    return { value: new Map(), failures: [] };
  }
  const [state, finalized] = await Promise.all([args.store.load(), readFinalizedBlock(args.client)]);
  const failures: LabelFailure[] = [];
  for (const source of uniqueExecutors(sources)) {
    try {
      await scanExecutor({ client: args.client, state, source, finalized, deadline: args.deadline });
    } catch (error) {
      failures.push({ label: source.label, error: error as Error });
    }
  }
  await args.store.save(state);
  const [balances, sourcePortals] = await Promise.all([
    readSubsidyBalances(args.client, sources, failures),
    readSourcePortals(args.client, sources, failures),
  ]);
  const metas = await readTokenMetas(args.client, sources, sourcePortals);
  const value: MigrationStatsByLabel = new Map();
  for (const label of new Set(sources.map(source => source.label))) {
    const own = sources.flatMap((source, index) =>
      source.label === label ? [{ source, balance: balances[index], sourcePortal: sourcePortals[index] }] : [],
    );
    value.set(label, summarize(own, { state, metas }));
  }
  return { value, failures };
}

function sourcesOf(manifest: DeploymentManifest, portalTokens: PortalTokens): Source[] {
  return manifest.deployments.flatMap(deployment =>
    (deployment.migrationSources ?? []).map(source => ({
      label: deployment.label,
      executor: getAddress(source.executor),
      subsidy: getAddress(source.subsidy),
      asset: portalToken(portalTokens, deployment.portal),
      payoutToken: getAddress(source.payoutToken),
      sourcePortal: getAddress(source.portal),
      fromBlock: source.fromBlock === undefined ? undefined : BigInt(source.fromBlock),
    })),
  );
}

function uniqueExecutors(sources: Source[]): Source[] {
  const byExecutor = new Map<string, Source>();
  for (const source of sources) {
    byExecutor.set(source.executor.toLowerCase(), byExecutor.get(source.executor.toLowerCase()) ?? source);
  }
  return [...byExecutor.values()];
}

async function scanExecutor(scan: {
  client: PublicClient;
  state: MigrationState;
  source: Source;
  finalized: bigint;
  deadline: Deadline;
}): Promise<void> {
  const { source } = scan;
  const key = source.executor.toLowerCase();
  const totals = (scan.state.executors[key] ??= emptyTotals(
    source.fromBlock === undefined ? scan.finalized : source.fromBlock - 1n,
  ));
  while (BigInt(totals.cursor) < scan.finalized && !scan.deadline.stopScan) {
    const fromBlock = BigInt(totals.cursor) + 1n;
    const toBlock = min(fromBlock + BLOCKS_PER_QUERY - 1n, scan.finalized);
    const logs = await scan.client.getLogs({
      address: source.executor,
      event: MIGRATED_EVENT,
      fromBlock,
      toBlock,
      strict: true,
    });
    for (const log of logs) {
      const flow = flowIndex(log.args.flow);
      totals.counts[flow] += 1;
      totals.volumes[flow] = (BigInt(totals.volumes[flow]) + log.args.migrated).toString();
      totals.tipVolume = (BigInt(totals.tipVolume) + log.args.relayerTip).toString();
    }
    totals.cursor = toBlock.toString();
  }
}

function emptyTotals(cursor: bigint): ExecutorTotals {
  return {
    cursor: cursor.toString(),
    counts: MIGRATION_FLOWS.map(() => 0),
    volumes: MIGRATION_FLOWS.map(() => '0'),
    tipVolume: '0',
  };
}

function flowIndex(value: number): number {
  if (MIGRATION_FLOWS[value] === undefined) {
    throw new Error(`Migrated event has unknown flow ${value}`);
  }
  return value;
}

async function readTokenMetas(
  client: PublicClient,
  sources: Source[],
  sourcePortals: (SourcePortalRead | undefined)[],
): Promise<Map<Address, TokenMeta>> {
  const tokens = [
    ...new Set([
      ...sources.flatMap(source => [source.asset, source.payoutToken]),
      ...sourcePortals.flatMap(read => (read === undefined ? [] : [read.token])),
    ]),
  ];
  const metas = await Promise.all(
    tokens.map(address =>
      Promise.all([
        client.readContract({ address, abi: erc20Abi, functionName: 'symbol' }),
        client.readContract({ address, abi: erc20Abi, functionName: 'decimals' }),
      ]),
    ),
  );
  return new Map(tokens.map((token, index) => [token, { symbol: metas[index][0], decimals: metas[index][1] }]));
}

async function readSubsidyBalances(
  client: PublicClient,
  sources: Source[],
  failures: LabelFailure[],
): Promise<(bigint | undefined)[]> {
  return await Promise.all(
    sources.map(source =>
      client
        .readContract({ address: source.payoutToken, abi: erc20Abi, functionName: 'balanceOf', args: [source.subsidy] })
        .catch((error: Error) => {
          failures.push({ label: source.label, error });
          return undefined;
        }),
    ),
  );
}

async function readSourcePortals(
  client: PublicClient,
  sources: Source[],
  failures: LabelFailure[],
): Promise<(SourcePortalRead | undefined)[]> {
  return await Promise.all(
    sources.map(async source => {
      try {
        const underlying = await client.readContract({
          address: source.sourcePortal,
          abi: OxidePortalAbi,
          functionName: 'UNDERLYING',
        });
        const token = getAddress(underlying);
        const balance = await client.readContract({
          address: token,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [source.sourcePortal],
        });
        return { token, balance };
      } catch (error) {
        failures.push({ label: source.label, error: error as Error });
        return undefined;
      }
    }),
  );
}

function summarize(
  own: { source: Source; balance?: bigint; sourcePortal?: SourcePortalRead }[],
  read: { state: MigrationState; metas: Map<Address, TokenMeta> },
): MigrationStats {
  const amount = (token: Address, value: bigint) => {
    const meta = read.metas.get(token)!;
    return { symbol: meta.symbol, amount: Number(formatUnits(value, meta.decimals)) };
  };
  const counted = uniqueExecutors(own.map(item => item.source)).flatMap(source => {
    const totals = read.state.executors[source.executor.toLowerCase()];
    return totals === undefined ? [] : [{ source, totals }];
  });
  const counts = MIGRATION_FLOWS.map(() => 0);
  const volumes = new Map<string, bigint>();
  const tips = new Map<Address, bigint>();
  for (const { source, totals } of counted) {
    MIGRATION_FLOWS.forEach((_, flow) => {
      counts[flow] += totals.counts[flow];
      add(volumes, `${source.asset}/${flow}`, BigInt(totals.volumes[flow]));
    });
    add(tips, source.asset, BigInt(totals.tipVolume));
  }
  const balances = new Map<Address, bigint>();
  for (const { source, balance } of own) {
    if (balance !== undefined) {
      add(balances, source.payoutToken, balance);
    }
  }
  return {
    counts: counted.length === 0 ? undefined : MIGRATION_FLOWS.map((flow, index) => ({ flow, count: counts[index] })),
    volumes: [...volumes].map(([key, value]) => {
      const [asset, flow] = key.split('/');
      return { ...amount(asset as Address, value), flow: MIGRATION_FLOWS[Number(flow)] };
    }),
    tips: [...tips].map(([asset, value]) => amount(asset, value)),
    subsidyBalances: [...balances].map(([token, value]) => amount(token, value)),
    sourcePortalBalances: [...sourcePortalBalances(own)].map(([token, value]) => amount(token, value)),
  };
}

function sourcePortalBalances(own: { source: Source; sourcePortal?: SourcePortalRead }[]): Map<Address, bigint> {
  const reads = new Map<Address, SourcePortalRead>();
  for (const { source, sourcePortal } of own) {
    if (sourcePortal !== undefined) {
      reads.set(source.sourcePortal, sourcePortal);
    }
  }
  const balances = new Map<Address, bigint>();
  for (const { token, balance } of reads.values()) {
    add(balances, token, balance);
  }
  return balances;
}

function add<K>(map: Map<K, bigint>, key: K, value: bigint): void {
  map.set(key, (map.get(key) ?? 0n) + value);
}

async function readFinalizedBlock(client: PublicClient): Promise<bigint> {
  const block = await client.getBlock({ blockTag: 'finalized' });
  if (block.number === undefined || block.number === null) {
    throw new Error('finalized L1 block has no number');
  }
  return block.number;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
