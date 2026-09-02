import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { type EventStateStore, type L1EventStats, parseEventState, updateEventStats } from './l1_events.js';
import type { DeploymentManifest } from './l1_stats.js';

const ACCOUNT_REGISTRY = '0x0000000000000000000000000000000000000001' as Address;
const PORTAL = '0x0000000000000000000000000000000000000002' as Address;
const CONTROLLER_A = '0x0000000000000000000000000000000000000003' as Address;
const CONTROLLER_B = '0x0000000000000000000000000000000000000004' as Address;

describe('updateEventStats', () => {
  it('starts at the finalized block without scanning history', async () => {
    const client = new FakeEventClient({ finalizedBlock: 100n });
    const store = new FakeEventStore(emptyState());

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: manifest(),
      store,
    });

    expect(result).toMatchObject({
      lastFinalizedBlock: 100n,
      registrationControllers: [CONTROLLER_A],
    });
    expect(client.logRequests).toEqual([]);
    expect(store.saved).toHaveLength(1);
  });

  it('accumulates finalized portal and registration events once', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 105n,
      events: {
        Deposit: [{ args: { amount: 10n } }, { args: { amount: 20n } }],
        WithdrawFromAztec: [{ args: { amount: 5n } }],
        TipReleased: [{ args: { amount: 2n } }],
        RegistrationControllerUpdated: [{ args: { oldController: CONTROLLER_A, newController: CONTROLLER_B } }],
        TermsApplied: [{ args: { fee: 3n } }, { args: { fee: 4n } }],
      },
    });
    const store = new FakeEventStore({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      registrationControllers: [CONTROLLER_A],
    });

    await expect(
      updateEventStats({ client: client as unknown as PublicClient, manifest: manifest(), store }),
    ).resolves.toEqual({
      lastFinalizedBlock: 105n,
      depositCount: 2n,
      depositVolume: 30n,
      withdrawalCount: 1n,
      withdrawalVolume: 5n,
      registrationCount: 2n,
      registrationFees: 7n,
      tipReleasedCount: 1n,
      tipReleasedVolume: 2n,
      registrationControllers: [CONTROLLER_A, CONTROLLER_B],
    });
    expect(client.logRequests).toEqual([
      { eventName: 'RegistrationControllerUpdated', fromBlock: 101n, toBlock: 105n },
      { eventName: 'Deposit', fromBlock: 101n, toBlock: 105n },
      { eventName: 'WithdrawFromAztec', fromBlock: 101n, toBlock: 105n },
      { eventName: 'TipReleased', fromBlock: 101n, toBlock: 105n },
      { eventName: 'TermsApplied', fromBlock: 101n, toBlock: 105n },
    ]);
  });

  it('limits catch-up work to 2000 blocks', async () => {
    const client = new FakeEventClient({ finalizedBlock: 5_000n });
    const store = new FakeEventStore({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      registrationControllers: [CONTROLLER_A],
    });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: manifest(),
      store,
    });

    expect(result.lastFinalizedBlock).toBe(2_100n);
    expect(client.logRequests.every(request => request.toBlock === 2_100n)).toBe(true);
  });

  it('does not advance the cursor when a log query fails', async () => {
    const client = new FakeEventClient({ finalizedBlock: 105n, errorEvent: 'Deposit' });
    const initial = { ...emptyState(), lastFinalizedBlock: 100n, registrationControllers: [CONTROLLER_A] };
    const store = new FakeEventStore(initial);

    await expect(
      updateEventStats({ client: client as unknown as PublicClient, manifest: manifest(), store }),
    ).rejects.toThrow('log query failed');
    expect(store.saved).toEqual([]);
    expect(store.state).toEqual(initial);
  });
});

describe('parseEventState', () => {
  it('loads the Terraform seed as an empty state', () => {
    expect(parseEventState('{"schemaVersion":1}')).toEqual(emptyState());
  });

  it('rejects an unsupported schema', () => {
    expect(() => parseEventState('{"schemaVersion":2}')).toThrow('unsupported L1 observer state schema');
  });
});

class FakeEventStore implements EventStateStore {
  readonly saved: L1EventStats[] = [];

  constructor(public state: L1EventStats) {}

  load(): Promise<L1EventStats> {
    return Promise.resolve(this.state);
  }

  save(state: L1EventStats): Promise<void> {
    this.state = state;
    this.saved.push(state);
    return Promise.resolve();
  }
}

class FakeEventClient {
  readonly logRequests: Array<{ eventName: string; fromBlock: bigint; toBlock: bigint }> = [];
  private readonly errorEvent?: string;
  private readonly events: Record<string, Array<{ args: Record<string, unknown> }>>;
  private readonly finalizedBlock: bigint;

  constructor(options: {
    finalizedBlock: bigint;
    errorEvent?: string;
    events?: Record<string, Array<{ args: Record<string, unknown> }>>;
  }) {
    this.errorEvent = options.errorEvent;
    this.events = options.events ?? {};
    this.finalizedBlock = options.finalizedBlock;
  }

  getBlock(): Promise<{ number: bigint }> {
    return Promise.resolve({ number: this.finalizedBlock });
  }

  readContract(): Promise<Address> {
    return Promise.resolve(CONTROLLER_A);
  }

  getLogs(args: {
    event: { name: string };
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<Array<{ args: Record<string, unknown> }>> {
    const eventName = args.event.name;
    this.logRequests.push({ eventName, fromBlock: args.fromBlock, toBlock: args.toBlock });
    if (eventName === this.errorEvent) {
      return Promise.reject(new Error('log query failed'));
    }
    return Promise.resolve(this.events[eventName] ?? []);
  }
}

function emptyState(): L1EventStats {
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

function manifest(): DeploymentManifest {
  return {
    schemaVersion: '3',
    shared: {
      chainId: '11155111',
      token: '0x0000000000000000000000000000000000000005',
      sipaFactory: '0x0000000000000000000000000000000000000006',
      accountFactory: '0x0000000000000000000000000000000000000007',
      accountRegistry: ACCOUNT_REGISTRY,
    },
    versions: {
      v1: { current: { portal: PORTAL }, history: [] },
    },
  };
}
