import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import type { Deadline } from './checks.js';
import type { DeploymentManifest } from './deployment_manifest.js';
import {
  MIGRATION_FLOWS,
  type MigrationState,
  type MigrationStore,
  emptyMigrationState,
  updateMigrations,
} from './migrations.js';
import { PORTAL, TOKEN, entry, manifestOf, portalTokensOf } from './test_helpers.js';

const EXECUTOR = '0x0000000000000000000000000000000000000301' as Address;
const SUBSIDY = '0x0000000000000000000000000000000000000302' as Address;
const OTHER_EXECUTOR = '0x0000000000000000000000000000000000000303' as Address;
const OTHER_SUBSIDY = '0x0000000000000000000000000000000000000304' as Address;
const SOURCE_PORTAL = '0x0000000000000000000000000000000000000201' as Address;
const PAYOUT_TOKEN = '0x0000000000000000000000000000000000000401' as Address;
const SOURCE_TOKEN = '0x0000000000000000000000000000000000000402' as Address;
const OPEN: Deadline = { expired: false, stopScan: false };
const UNIT = 10n ** 18n;

type MigratedLog = { block: bigint; flow: number; migrated: bigint; relayerTip: bigint };

describe('updateMigrations', () => {
  it('counts Migrated events from the deploy block of the entry, by flow, in bounded queries', async () => {
    const client = new FakeClient({
      finalized: 5_500n,
      logs: {
        [EXECUTOR]: [
          migrated(1_200n, 1, 10n * UNIT, UNIT),
          migrated(3_100n, 1, 5n * UNIT, 0n),
          migrated(5_000n, 3, 2n * UNIT, 0n),
        ],
      },
      balances: { [SUBSIDY]: 40n * UNIT, [SOURCE_PORTAL]: 33n * UNIT },
    });
    const store = memoryStore();

    const { value, failures } = await run(client, store, manifestWith([migration(EXECUTOR, SUBSIDY)], '1000'));

    expect(failures).toEqual([]);
    expect(client.logQueries).toEqual([
      [EXECUTOR, 1_000n, 2_999n],
      [EXECUTOR, 3_000n, 4_999n],
      [EXECUTOR, 5_000n, 5_500n],
    ]);
    expect(value.get('v1')).toEqual({
      counts: countsOf([0, 2, 0, 1]),
      volumes: [
        { symbol: 'TKN', flow: 'withdrawal', amount: 0 },
        { symbol: 'TKN', flow: 'frozen_notes_refund', amount: 15 },
        { symbol: 'TKN', flow: 'frozen_deposits_refund', amount: 0 },
        { symbol: 'TKN', flow: 'unprocessed_deposit_refund', amount: 2 },
      ],
      tips: [{ symbol: 'TKN', amount: 1 }],
      subsidyBalances: [{ symbol: 'PAY', amount: 40 }],
      sourcePortalBalances: [{ symbol: 'OLD', amount: 33 }],
    });
    expect(store.state.executors[EXECUTOR.toLowerCase()].cursor).toBe('5500');
  });

  it('continues from the saved cursor and adds only the new events', async () => {
    const store = memoryStore();
    const manifest = manifestWith([migration(EXECUTOR, SUBSIDY)], '1000');
    const first = new FakeClient({ finalized: 2_000n, logs: { [EXECUTOR]: [migrated(1_500n, 0, UNIT, 0n)] } });
    await run(first, store, manifest);

    const client = new FakeClient({
      finalized: 2_100n,
      logs: { [EXECUTOR]: [migrated(1_500n, 0, UNIT, 0n), migrated(2_050n, 0, UNIT, 0n)] },
    });
    const { value } = await run(client, store, manifest);

    expect(client.logQueries).toEqual([[EXECUTOR, 2_001n, 2_100n]]);
    expect(value.get('v1')?.counts).toEqual(countsOf([2, 0, 0, 0]));
  });

  it('starts at the finalized block when the entry has no deploy block', async () => {
    const client = new FakeClient({ finalized: 9_000n, logs: { [EXECUTOR]: [migrated(8_000n, 1, UNIT, 0n)] } });
    const store = memoryStore();

    const { value } = await run(client, store, manifestWith([migration(EXECUTOR, SUBSIDY)]));

    expect(client.logQueries).toEqual([]);
    expect(value.get('v1')?.counts).toEqual(countsOf([0, 0, 0, 0]));
    expect(store.state.executors[EXECUTOR.toLowerCase()].cursor).toBe('9000');
  });

  it('stops at the scan deadline and keeps the progress', async () => {
    const client = new FakeClient({ finalized: 9_000n, logs: {} });
    const deadline = { expired: false, stopScan: false };
    client.afterQuery = () => (deadline.stopScan = true);
    const store = memoryStore();

    await updateMigrations({
      client: client as unknown as PublicClient,
      manifest: manifestWith([migration(EXECUTOR, SUBSIDY)], '1000'),
      portalTokens: portalTokensOf(manifestWith([migration(EXECUTOR, SUBSIDY)], '1000')),
      store,
      deadline,
    });

    expect(client.logQueries).toEqual([[EXECUTOR, 1_000n, 2_999n]]);
    expect(store.state.executors[EXECUTOR.toLowerCase()].cursor).toBe('2999');
  });

  it('reports the label of a failed executor scan and still scans the other executors', async () => {
    const failure = new Error('log query failed');
    const client = new FakeClient({
      finalized: 1_500n,
      logs: { [OTHER_EXECUTOR]: [migrated(1_100n, 2, 3n * UNIT, 0n)] },
      failingExecutors: { [EXECUTOR]: failure },
      balances: { [SUBSIDY]: UNIT, [OTHER_SUBSIDY]: 2n * UNIT },
    });
    const store = memoryStore();
    const manifest = manifestWith([migration(EXECUTOR, SUBSIDY), migration(OTHER_EXECUTOR, OTHER_SUBSIDY)], '1000');

    const { value, failures } = await run(client, store, manifest);

    expect(failures).toEqual([{ label: 'v1', error: failure }]);
    expect(store.state.executors[EXECUTOR.toLowerCase()].cursor).toBe('999');
    expect(value.get('v1')?.counts).toEqual(countsOf([0, 0, 1, 0]));
    expect(value.get('v1')?.subsidyBalances).toEqual([{ symbol: 'PAY', amount: 3 }]);
  });

  it('counts a source portal that two migration features share once', async () => {
    const client = new FakeClient({ finalized: 1_000n, logs: {}, balances: { [SOURCE_PORTAL]: 7n * UNIT } });
    const manifest = manifestWith([migration(EXECUTOR, SUBSIDY), migration(OTHER_EXECUTOR, OTHER_SUBSIDY)], '1000');

    const { value } = await run(client, memoryStore(), manifest);

    expect(value.get('v1')?.sourcePortalBalances).toEqual([{ symbol: 'OLD', amount: 7 }]);
  });

  it('reports the label of a failed source portal read and keeps the other migration stats', async () => {
    const failure = new Error('UNDERLYING reverted');
    const client = new FakeClient({
      finalized: 1_500n,
      logs: { [EXECUTOR]: [migrated(1_100n, 1, UNIT, 0n)] },
      balances: { [SUBSIDY]: UNIT },
      failingUnderlying: failure,
    });

    const { value, failures } = await run(client, memoryStore(), manifestWith([migration(EXECUTOR, SUBSIDY)], '1000'));

    expect(failures).toEqual([{ label: 'v1', error: failure }]);
    expect(value.get('v1')?.counts).toEqual(countsOf([0, 1, 0, 0]));
    expect(value.get('v1')?.subsidyBalances).toEqual([{ symbol: 'PAY', amount: 1 }]);
    expect(value.get('v1')?.sourcePortalBalances).toEqual([]);
  });

  it('publishes nothing and reads no state when the manifest has no migration features', async () => {
    const client = new FakeClient({ finalized: 1_000n, logs: {} });
    const store = memoryStore();

    const { value } = await run(client, store, manifestOf([entry()]));

    expect(value).toEqual(new Map());
    expect(store.loads).toBe(0);
  });
});

function countsOf(counts: number[]) {
  return MIGRATION_FLOWS.map((flow, index) => ({ flow, count: counts[index] }));
}

function run(client: FakeClient, store: MigrationStore, manifest: DeploymentManifest) {
  return updateMigrations({
    client: client as unknown as PublicClient,
    manifest,
    portalTokens: portalTokensOf(manifest),
    store,
    deadline: OPEN,
  });
}

function migration(executor: Address, subsidy: Address) {
  return {
    project: 'migration',
    bridges: { destination: 'brg-v1' },
    contracts: { migrationExecutor: executor, migrationExecutorSubsidy: subsidy },
    variables: { sourcePortal: SOURCE_PORTAL, payoutToken: PAYOUT_TOKEN },
  };
}

function manifestWith(features: Record<string, unknown>[], deployedAtBlock?: string): DeploymentManifest {
  return manifestOf([
    entry({
      portal: PORTAL,
      bridgeId: 'brg-v1',
      ...(deployedAtBlock === undefined ? {} : { deployedAtBlock }),
      features: Object.fromEntries(features.map((feature, index) => [`fea-mig-${index}`, feature])),
    }),
  ]);
}

function migrated(block: bigint, flow: number, amount: bigint, relayerTip: bigint): MigratedLog {
  return { block, flow, migrated: amount, relayerTip };
}

function memoryStore(): MigrationStore & { state: MigrationState; loads: number } {
  const store = {
    state: emptyMigrationState(),
    loads: 0,
    load() {
      store.loads += 1;
      return Promise.resolve(JSON.parse(JSON.stringify(store.state)) as MigrationState);
    },
    save(state: MigrationState) {
      store.state = state;
      return Promise.resolve();
    },
  };
  return store;
}

class FakeClient {
  readonly logQueries: [Address, bigint, bigint][] = [];
  afterQuery?: () => void;

  constructor(
    private readonly options: {
      finalized: bigint;
      logs: Record<string, MigratedLog[]>;
      failingExecutors?: Record<string, Error>;
      balances?: Record<string, bigint>;
      failingUnderlying?: Error;
    },
  ) {}

  getBlock(): Promise<{ number: bigint }> {
    return Promise.resolve({ number: this.options.finalized });
  }

  getLogs(args: { address: Address; fromBlock: bigint; toBlock: bigint }) {
    this.logQueries.push([args.address, args.fromBlock, args.toBlock]);
    this.afterQuery?.();
    const failure = this.options.failingExecutors?.[args.address];
    if (failure !== undefined) {
      return Promise.reject(failure);
    }
    return Promise.resolve(
      (this.options.logs[args.address] ?? [])
        .filter(log => log.block >= args.fromBlock && log.block <= args.toBlock)
        .map(log => ({ args: { flow: log.flow, migrated: log.migrated, relayerTip: log.relayerTip } })),
    );
  }

  readContract(args: { address: Address; functionName: string; args?: Address[] }): Promise<string | number | bigint> {
    if (args.functionName === 'symbol') {
      return Promise.resolve(args.address === TOKEN ? 'TKN' : args.address === SOURCE_TOKEN ? 'OLD' : 'PAY');
    }
    if (args.functionName === 'UNDERLYING') {
      return this.options.failingUnderlying === undefined
        ? Promise.resolve(SOURCE_TOKEN)
        : Promise.reject(this.options.failingUnderlying);
    }
    if (args.functionName === 'decimals') {
      return Promise.resolve(18);
    }
    return Promise.resolve(this.options.balances?.[args.args![0]] ?? 0n);
  }
}
