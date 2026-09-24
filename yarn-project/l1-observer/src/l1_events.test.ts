import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { type DeploymentManifest, parseManifest } from './deployment_manifest.js';
import { type EventStateStore, type L1EventStats, parseEventState, updateEventStats } from './l1_events.js';

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const NAME_REGISTRY_A = '0x0000000000000000000000000000000000000001' as Address;
const NAME_REGISTRY_B = '0x0000000000000000000000000000000000000011' as Address;
const PORTAL_A = '0x0000000000000000000000000000000000000002' as Address;
const PORTAL_B = '0x0000000000000000000000000000000000000012' as Address;
const CONTROLLER_A = '0x0000000000000000000000000000000000000003' as Address;
const CONTROLLER_B = '0x0000000000000000000000000000000000000004' as Address;
const CORE_EVENTS = new Set([
  'RegistrationControllerUpdated',
  'Deposit',
  'WithdrawalOrRefund',
  'TipReleased',
  'TermsApplied',
]);

describe('updateEventStats', () => {
  it('starts at the finalized block with the controller of every registry', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 100n,
      controllers: { [NAME_REGISTRY_A]: CONTROLLER_B, [NAME_REGISTRY_B]: CONTROLLER_A },
    });
    const store = new FakeEventStore(emptyState());

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: twoEntryManifest(),
      store,
    });

    expect(result).toMatchObject({
      lastFinalizedBlock: 100n,
      registrationControllers: [CONTROLLER_A, CONTROLLER_B],
    });
    expect(client.controllerReads).toEqual([NAME_REGISTRY_A, NAME_REGISTRY_B]);
    expect(client.logRequests).toEqual([]);
    expect(store.saved).toHaveLength(1);
  });

  it('starts with no controller when the registry has none', async () => {
    const client = new FakeEventClient({ finalizedBlock: 100n, controllers: { [NAME_REGISTRY_A]: ZERO } });
    const store = new FakeEventStore(emptyState());

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.registrationControllers).toEqual([]);
  });

  it('accumulates finalized portal and registration events once', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 105n,
      events: {
        Deposit: [{ args: { amount: 10n } }, { args: { amount: 20n } }],
        WithdrawalOrRefund: [
          { args: { flow: 0, executionAmount: 5n } },
          { args: { flow: 0, executionAmount: 6n } },
          { args: { flow: 2, executionAmount: 7n } },
        ],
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
      updateEventStats({ client: client as unknown as PublicClient, manifest: twoEntryManifest(), store }),
    ).resolves.toEqual({
      lastFinalizedBlock: 105n,
      depositCount: 2n,
      depositVolume: 30n,
      withdrawalCount: 2n,
      withdrawalVolume: 11n,
      refundCount: 1n,
      refundVolume: 7n,
      registrationCount: 2n,
      registrationFees: 7n,
      tipReleasedCount: 1n,
      tipReleasedVolume: 2n,
      registrationControllers: [CONTROLLER_A, CONTROLLER_B],
      knownPortals: [
        { portal: PORTAL_A, label: 'v1' },
        { portal: PORTAL_B, label: 'v2' },
      ],
      provenCheckpoints: [],
      finalized: { number: 105n, timestamp: 1_700_000_105n },
      protocolEvents: expect.objectContaining({ ['tee_added_other']: 0 }),
    });
    expect(client.logRequests.filter(request => CORE_EVENTS.has(request.eventName))).toEqual([
      {
        address: [NAME_REGISTRY_A, NAME_REGISTRY_B],
        eventName: 'RegistrationControllerUpdated',
        fromBlock: 101n,
        toBlock: 105n,
      },
      { address: [PORTAL_A, PORTAL_B], eventName: 'Deposit', fromBlock: 101n, toBlock: 105n },
      { address: [PORTAL_A, PORTAL_B], eventName: 'WithdrawalOrRefund', fromBlock: 101n, toBlock: 105n },
      { address: [PORTAL_A, PORTAL_B], eventName: 'TipReleased', fromBlock: 101n, toBlock: 105n },
      { address: [CONTROLLER_A, CONTROLLER_B], eventName: 'TermsApplied', fromBlock: 101n, toBlock: 105n },
    ]);
  });

  it('ignores the zero address in a controller update', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 105n,
      events: { RegistrationControllerUpdated: [{ args: { oldController: ZERO, newController: CONTROLLER_A } }] },
    });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.registrationControllers).toEqual([CONTROLLER_A]);
  });

  it('skips the registration scan when no controller is known', async () => {
    const client = new FakeEventClient({ finalizedBlock: 105n });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.registrationCount).toBe(0n);
    expect(
      client.logRequests.map(request => request.eventName).filter(eventName => CORE_EVENTS.has(eventName)),
    ).toEqual(['RegistrationControllerUpdated', 'Deposit', 'WithdrawalOrRefund', 'TipReleased']);
  });

  it('returns the stored state when no new block is finalized', async () => {
    const client = new FakeEventClient({ finalizedBlock: 100n });
    const stored = {
      ...emptyState(),
      lastFinalizedBlock: 100n,
      depositCount: 7n,
      knownPortals: [{ portal: PORTAL_A, label: 'v1' }],
    };
    const store = new FakeEventStore(stored);

    await expect(
      updateEventStats({ client: client as unknown as PublicClient, manifest: singleEntryManifest(), store }),
    ).resolves.toEqual({ ...stored, finalized: { number: 100n, timestamp: 1_700_000_100n } });
    expect(client.logRequests).toEqual([]);
    expect(store.saved).toEqual([]);
  });

  it('keeps scanning a portal after the manifest drops it', async () => {
    const client = new FakeEventClient({ finalizedBlock: 105n });
    const store = new FakeEventStore({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      knownPortals: [
        { portal: PORTAL_B, label: 'v2' },
        { portal: PORTAL_A, label: 'v1' },
      ],
    });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.knownPortals).toEqual([
      { portal: PORTAL_B, label: 'v2' },
      { portal: PORTAL_A, label: 'v1' },
    ]);
    const deposit = client.logRequests.find(request => request.eventName === 'Deposit');
    expect(deposit?.address).toEqual([PORTAL_A, PORTAL_B]);
    expect(store.saved.at(-1)?.knownPortals).toEqual(result.knownPortals);
  });

  it('reads remembered portals from stored state, and none from older state', () => {
    const base = { schemaVersion: 1, depositCount: '0' };
    expect(
      parseEventState(JSON.stringify({ ...base, knownPortals: [{ portal: PORTAL_B.toLowerCase(), label: 'v2' }] }))
        .knownPortals,
    ).toEqual([{ portal: PORTAL_B, label: 'v2' }]);
    expect(parseEventState(JSON.stringify(base)).knownPortals).toEqual([]);
    expect(() => parseEventState(JSON.stringify({ ...base, knownPortals: [{ portal: PORTAL_B }] }))).toThrow(
      'invalid L1 observer state knownPortals',
    );
  });

  it('remembers a new manifest portal even when no new block is finalized', async () => {
    const client = new FakeEventClient({ finalizedBlock: 100n });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n });

    await updateEventStats({ client: client as unknown as PublicClient, manifest: singleEntryManifest(), store });

    expect(store.saved).toHaveLength(1);
    expect(store.saved[0].knownPortals).toEqual([{ portal: PORTAL_A, label: 'v1' }]);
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
      manifest: singleEntryManifest(),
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
      updateEventStats({ client: client as unknown as PublicClient, manifest: singleEntryManifest(), store }),
    ).rejects.toThrow('log query failed');
    expect(store.saved).toEqual([]);
    expect(store.state).toEqual(initial);
  });

  it('rejects a finalized block without a number', async () => {
    const client = new FakeEventClient({ finalizedBlock: undefined });
    const store = new FakeEventStore(emptyState());

    await expect(
      updateEventStats({ client: client as unknown as PublicClient, manifest: singleEntryManifest(), store }),
    ).rejects.toThrow('finalized L1 block has no number');
  });
});

describe('parseEventState', () => {
  it('loads the Terraform seed as an empty state', () => {
    expect(parseEventState('{"schemaVersion":1}')).toEqual(emptyState());
  });

  it('loads a saved state', () => {
    const value = JSON.stringify({
      schemaVersion: 1,
      lastFinalizedBlock: '100',
      depositCount: '2',
      registrationControllers: [CONTROLLER_A.toLowerCase()],
    });

    expect(parseEventState(value)).toEqual({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      depositCount: 2n,
      registrationControllers: [CONTROLLER_A],
    });
  });

  it('rejects an unsupported schema', () => {
    expect(() => parseEventState('{"schemaVersion":2}')).toThrow('unsupported L1 observer state schema');
  });

  it('rejects a non-numeric counter', () => {
    expect(() => parseEventState('{"schemaVersion":1,"depositCount":"x"}')).toThrow(
      'invalid L1 observer state field depositCount',
    );
  });

  it('rejects a malformed controller list', () => {
    expect(() => parseEventState('{"schemaVersion":1,"registrationControllers":[1]}')).toThrow(
      'invalid L1 observer state registrationControllers',
    );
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
  readonly controllerReads: Address[] = [];
  readonly logRequests: Array<{ address: Address | Address[]; eventName: string; fromBlock: bigint; toBlock: bigint }> =
    [];
  private readonly controllers: Record<Address, Address>;
  private readonly errorEvent?: string;
  private readonly events: Record<string, Array<{ args: Record<string, unknown> }>>;
  private readonly finalizedBlock?: bigint;

  constructor(options: {
    finalizedBlock?: bigint;
    controllers?: Record<Address, Address>;
    errorEvent?: string;
    events?: Record<string, Array<{ args: Record<string, unknown> }>>;
  }) {
    this.controllers = options.controllers ?? { [NAME_REGISTRY_A]: CONTROLLER_A };
    this.errorEvent = options.errorEvent;
    this.events = options.events ?? {};
    this.finalizedBlock = options.finalizedBlock;
  }

  getBlock(): Promise<{ number?: bigint; timestamp: bigint }> {
    return Promise.resolve({ number: this.finalizedBlock, timestamp: 1_700_000_000n + (this.finalizedBlock ?? 0n) });
  }

  readContract(args: { address: Address }): Promise<Address> {
    this.controllerReads.push(args.address);
    return Promise.resolve(this.controllers[args.address] ?? ZERO);
  }

  getLogs(args: {
    address: Address | Address[];
    event: { name: string };
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<Array<{ args: Record<string, unknown> }>> {
    const eventName = args.event.name;
    this.logRequests.push({ address: args.address, eventName, fromBlock: args.fromBlock, toBlock: args.toBlock });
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

function singleEntryManifest(): DeploymentManifest {
  return manifest4([entry()]);
}

function twoEntryManifest(): DeploymentManifest {
  return manifest4([entry(), entry({ portal: PORTAL_B, label: 'v2', nameRegistry: NAME_REGISTRY_B })]);
}

function manifest4(deployments: Record<string, unknown>[]): DeploymentManifest {
  return parseManifest('https://manifests.example/dev.v4.json', { schemaVersion: '4', deployments });
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    portal: PORTAL_A,
    label: 'v1',
    chainId: '11155111',
    token: '0x0000000000000000000000000000000000000005',
    sipaFactory: '0x0000000000000000000000000000000000000006',
    accountFactory: '0x0000000000000000000000000000000000000007',
    nameRegistry: NAME_REGISTRY_A,
    depositSubsidy: '0x0000000000000000000000000000000000000008',
    withdrawalSubsidy: '0x0000000000000000000000000000000000000009',
    proverSubsidy: '0x000000000000000000000000000000000000000c',
    fpcFunder: '0x000000000000000000000000000000000000000a',
    ...overrides,
  };
}
