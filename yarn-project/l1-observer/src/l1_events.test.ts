import type { SSMClient } from '@aws-sdk/client-ssm';
import { describe, expect, it } from '@jest/globals';
import { type Address, ContractFunctionZeroDataError, type PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { type DeploymentManifest, parseManifest } from './deployment_manifest.js';
import { type L2Checks, publishAndSaveEvents } from './handler.js';
import {
  type EventStateStore,
  type L1EventStats,
  SsmEventStateStore,
  parseEventState,
  updateEventStats,
} from './l1_events.js';
import {
  MANIFEST_URL,
  NAME_REGISTRY,
  PORTAL,
  TOKEN,
  ZERO_ADDRESS,
  deploymentOf,
  entry,
  manifestOf,
  portalTokensOf,
  releasesDocument,
} from './test_helpers.js';

const NAME_REGISTRY_B = '0x0000000000000000000000000000000000000011' as Address;
const PORTAL_B = '0x0000000000000000000000000000000000000012' as Address;
const CONTROLLER_A = '0x0000000000000000000000000000000000000003' as Address;
const CONTROLLER_B = '0x0000000000000000000000000000000000000004' as Address;
const OTHER_TOKEN = '0x0000000000000000000000000000000000000021' as Address;

describe('updateEventStats', () => {
  it('starts at the finalized block with the controller of every registry', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 100n,
      controllers: { [NAME_REGISTRY]: CONTROLLER_B, [NAME_REGISTRY_B]: CONTROLLER_A },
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
      scanned: 'finalized',
    });
    expect(client.controllerReads).toEqual([NAME_REGISTRY, NAME_REGISTRY_B]);
    expect(client.logRequests).toEqual([]);
    expect(store.saved).toEqual([]);
  });

  it('starts with no controller when the registry has none', async () => {
    const client = new FakeEventClient({ finalizedBlock: 100n, controllers: { [NAME_REGISTRY]: ZERO_ADDRESS } });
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
          { args: { flow: 0, nullifier: '0x05', executionAmount: 5n } },
          { args: { flow: 0, nullifier: '0x06', executionAmount: 6n } },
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
      tokenVolumes: {},
      escrowBalances: { [PORTAL]: 0n, [PORTAL_B]: 0n },
      escrowUnexplained: [],
      claimedWithdrawals: [
        { portal: PORTAL, id: '0x05' },
        { portal: PORTAL, id: '0x06' },
      ],
      deferredClaims: [],
      scanned: 'finalized',
    });
    expect(client.logRequests).toEqual([
      {
        address: [NAME_REGISTRY, NAME_REGISTRY_B],
        eventName: 'RegistrationControllerUpdated',
        fromBlock: 101n,
        toBlock: 105n,
      },
      { address: [PORTAL, PORTAL_B], eventName: 'Deposit', fromBlock: 101n, toBlock: 105n },
      { address: [PORTAL, PORTAL_B], eventName: 'WithdrawalOrRefund', fromBlock: 101n, toBlock: 105n },
      { address: [PORTAL, PORTAL_B], eventName: 'TipReleased', fromBlock: 101n, toBlock: 105n },
      { address: [CONTROLLER_A, CONTROLLER_B], eventName: 'TermsApplied', fromBlock: 101n, toBlock: 105n },
    ]);
    expect(store.saved).toEqual([]);
  });

  it('ignores the zero address in a controller update', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 105n,
      events: {
        RegistrationControllerUpdated: [{ args: { oldController: ZERO_ADDRESS, newController: CONTROLLER_A } }],
      },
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
    expect(client.logRequests.map(request => request.eventName)).toEqual([
      'RegistrationControllerUpdated',
      'Deposit',
      'WithdrawalOrRefund',
      'TipReleased',
    ]);
  });

  it('skips the controller scan and keeps known controllers when no entry has a name registry', async () => {
    const client = new FakeEventClient({ finalizedBlock: 105n });
    const store = new FakeEventStore({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      registrationControllers: [CONTROLLER_A],
    });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: manifestOf([entry({ nameRegistry: undefined })]),
      store,
    });

    expect(result.registrationControllers).toEqual([CONTROLLER_A]);
    expect(client.logRequests.map(request => request.eventName)).toEqual([
      'Deposit',
      'WithdrawalOrRefund',
      'TipReleased',
      'TermsApplied',
    ]);
  });

  it('returns the stored state when no new block is finalized', async () => {
    const client = new FakeEventClient({ finalizedBlock: 100n });
    const stored = { ...emptyState(), lastFinalizedBlock: 100n, depositCount: 7n };
    const store = new FakeEventStore(stored);

    await expect(
      updateEventStats({ client: client as unknown as PublicClient, manifest: singleEntryManifest(), store }),
    ).resolves.toEqual(stored);
    expect(client.logRequests).toEqual([]);
    expect(store.saved).toEqual([]);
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
    expect(result.scanned).toBe('capped');
  });

  it('fails when a log query fails', async () => {
    const client = new FakeEventClient({ finalizedBlock: 105n, errorEvent: 'Deposit' });
    const store = new FakeEventStore({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      registrationControllers: [CONTROLLER_A],
    });

    await expect(
      updateEventStats({ client: client as unknown as PublicClient, manifest: singleEntryManifest(), store }),
    ).rejects.toThrow('log query failed');
  });

  it('does not reconcile the escrow in a catch-up window that ends before the finalized block', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 5_000n,
      balances: { [PORTAL]: 60n },
      fpc: { [PORTAL]: new Error('no archive state') },
    });
    const store = new FakeEventStore({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      escrowBalances: { [PORTAL]: 100n },
    });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result).toMatchObject({ lastFinalizedBlock: 2_100n, escrowBalances: {}, escrowUnexplained: [] });
    expect(client.balanceReads).toEqual([]);
  });

  it('reconciles a balanced escrow window to zero', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 105n,
      balances: { [PORTAL]: 108n },
      eventsByAddress: {
        [PORTAL]: {
          Deposit: [{ args: { amount: 20n } }],
          WithdrawalOrRefund: [{ args: { flow: 0, executionAmount: 9n } }],
          TipReleased: [{ args: { amount: 3n } }],
        },
      },
    });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n, escrowBalances: { [PORTAL]: 100n } });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.escrowUnexplained).toEqual([{ portal: PORTAL, label: 'v1', token: TOKEN, amount: 0n }]);
    expect(result.escrowBalances).toEqual({ [PORTAL]: 108n });
    expect(client.balanceReads).toEqual([{ portal: PORTAL, blockNumber: 105n }]);
  });

  it('counts the FPC funding cuts of a portal that has an FPC funder', async () => {
    const funder = '0x00000000000000000000000000000000000000f1' as Address;
    const client = new FakeEventClient({
      finalizedBlock: 105n,
      balances: { [PORTAL]: 112n },
      fpc: { [PORTAL]: { FPC_FUNDER: funder, FPC_FUNDING_CUT: 1n } },
      eventsByAddress: {
        [PORTAL]: {
          Deposit: [{ args: { amount: 20n } }],
          WithdrawalOrRefund: [{ args: { flow: 0, nullifier: '0x01', executionAmount: 7n } }],
        },
        [TOKEN]: { Transfer: [{ args: { from: PORTAL, value: 1n } }, { args: { from: PORTAL, value: 1n } }] },
      },
    });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n, escrowBalances: { [PORTAL]: 100n } });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.escrowUnexplained).toEqual([{ portal: PORTAL, label: 'v1', token: TOKEN, amount: 0n }]);
    expect(result.claimedWithdrawals).toEqual([{ portal: PORTAL, id: '0x01' }]);
  });

  it('fails when the FPC funder read of a portal fails without a revert', async () => {
    const outage = new Error('rpc down');
    const client = new FakeEventClient({ finalizedBlock: 105n, fpc: { [PORTAL]: outage } });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n, escrowBalances: { [PORTAL]: 100n } });

    await expect(
      updateEventStats({ client: client as unknown as PublicClient, manifest: singleEntryManifest(), store }),
    ).rejects.toBe(outage);
  });

  it('reports an escrow drop that no event explains', async () => {
    const client = new FakeEventClient({
      finalizedBlock: 105n,
      balances: { [PORTAL]: 60n },
      eventsByAddress: { [PORTAL]: { WithdrawalOrRefund: [{ args: { flow: 2, executionAmount: 10n } }] } },
    });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n, escrowBalances: { [PORTAL]: 100n } });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.escrowUnexplained).toEqual([{ portal: PORTAL, label: 'v1', token: TOKEN, amount: -30n }]);
  });

  it('reports the unexplained change of each portal of a label without netting them', async () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      releasesDocument([deploymentOf(entry(), entry({ portal: PORTAL_B, nameRegistry: NAME_REGISTRY_B }))]),
    );
    const client = new FakeEventClient({ finalizedBlock: 105n, balances: { [PORTAL]: 70n, [PORTAL_B]: 130n } });
    const store = new FakeEventStore({
      ...emptyState(),
      lastFinalizedBlock: 100n,
      escrowBalances: { [PORTAL]: 100n, [PORTAL_B]: 100n },
    });

    const result = await updateEventStats({ client: client as unknown as PublicClient, manifest, store });

    expect(result.escrowUnexplained).toEqual([
      { portal: PORTAL, label: 'v1', token: TOKEN, amount: -30n },
      { portal: PORTAL_B, label: 'v1', token: TOKEN, amount: 30n },
    ]);
  });

  it('keeps a first escrow balance without a reconciliation', async () => {
    const client = new FakeEventClient({ finalizedBlock: 105n, balances: { [PORTAL]: 60n } });
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n });

    const result = await updateEventStats({
      client: client as unknown as PublicClient,
      manifest: singleEntryManifest(),
      store,
    });

    expect(result.escrowUnexplained).toEqual([]);
    expect(result.escrowBalances).toEqual({ [PORTAL]: 60n });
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

  it('loads token volumes from the current schema', () => {
    const value = JSON.stringify({
      schemaVersion: 2,
      tokenVolumes: {
        [TOKEN.toLowerCase()]: { deposit: '3', withdrawal: '4', refund: '5', tipReleased: '7' },
      },
    });

    expect(parseEventState(value)).toEqual({
      ...emptyState(),
      tokenVolumes: {
        [TOKEN]: { deposit: 3n, withdrawal: 4n, refund: 5n, tipReleased: 7n },
      },
    });
  });

  it('round-trips the escrow balances through SSM', async () => {
    const sent: Array<{ input: { Value?: string } }> = [];
    const ssm = { send: (command: { input: { Value?: string } }) => Promise.resolve(sent.push(command)) };
    const store = new SsmEventStateStore('state', ssm as unknown as SSMClient);

    await store.save({ ...emptyState(), escrowBalances: { [PORTAL]: 12n }, escrowUnexplained: [] });

    expect(parseEventState(sent[0].input.Value!).escrowBalances).toEqual({ [PORTAL]: 12n });
  });

  it('round-trips the deferred claims through SSM', async () => {
    const sent: Array<{ input: { Value?: string } }> = [];
    const ssm = { send: (command: { input: { Value?: string } }) => Promise.resolve(sent.push(command)) };
    const store = new SsmEventStateStore('state', ssm as unknown as SSMClient);
    const deferredClaims = [{ portal: PORTAL, id: '0x0a' as const, attempts: 2 }];

    await store.save({ ...emptyState(), deferredClaims });

    expect(parseEventState(sent[0].input.Value!).deferredClaims).toEqual(deferredClaims);
  });

  it('rejects a malformed deferred claim', () => {
    expect(() => parseEventState('{"schemaVersion":2,"tokenVolumes":{},"deferredClaims":[{"id":"0x0a"}]}')).toThrow(
      'invalid L1 observer state deferredClaims',
    );
  });

  it('rejects an unsupported schema', () => {
    expect(() => parseEventState('{"schemaVersion":3}')).toThrow('unsupported L1 observer state schema');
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

describe('event scan with a failing withdrawal check', () => {
  it('saves the counters and reconciles the escrow while the withdrawal check of a label keeps failing', async () => {
    const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n, escrowBalances: { [PORTAL]: 100n } });
    const published: Array<Pick<L1EventStats, 'withdrawalCount' | 'escrowUnexplained'>> = [];
    const runs = [
      { finalizedBlock: 3_000n, balance: 90n },
      { finalizedBlock: 3_000n, balance: 60n },
      { finalizedBlock: 3_005n, balance: 20n },
    ];
    for (const [index, { finalizedBlock, balance }] of runs.entries()) {
      const nullifier = `0x0${index}`;
      const client = new FakeEventClient({
        finalizedBlock,
        balances: { [PORTAL]: balance },
        events: { WithdrawalOrRefund: [{ args: { flow: 0, nullifier, executionAmount: 10n } }] },
      });
      const events = await updateEventStats({
        client: client as unknown as PublicClient,
        manifest: singleEntryManifest(),
        store,
      });
      await publishAndSaveEvents(
        { manifest: singleEntryManifest(), events, l2: failedWithdrawalCheck(), store },
        () => {
          published.push({ withdrawalCount: events.withdrawalCount, escrowUnexplained: events.escrowUnexplained });
          return Promise.resolve();
        },
      );
    }

    expect(published).toEqual([
      { withdrawalCount: 1n, escrowUnexplained: [] },
      { withdrawalCount: 2n, escrowUnexplained: [] },
      { withdrawalCount: 3n, escrowUnexplained: [{ portal: PORTAL, label: 'v1', token: TOKEN, amount: -30n }] },
    ]);
    expect(store.state).toMatchObject({
      lastFinalizedBlock: 3_005n,
      escrowBalances: { [PORTAL]: 20n },
      deferredClaims: [
        { portal: PORTAL, id: '0x00', attempts: 3 },
        { portal: PORTAL, id: '0x01', attempts: 2 },
        { portal: PORTAL, id: '0x02', attempts: 1 },
      ],
    });
  });
});

function failedWithdrawalCheck(): L2Checks {
  return {
    nodes: { name: 'nodes', value: new Map([['v1', {} as ObserverNode]]), failed: false },
    withdrawals: { name: 'withdrawals', value: undefined, failed: true },
  } as L2Checks;
}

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

  private readonly eventsByAddress: Record<string, Record<string, Array<{ args: Record<string, unknown> }>>>;
  private readonly balances: Record<string, bigint>;
  private readonly fpc: Record<string, { FPC_FUNDER: Address; FPC_FUNDING_CUT: bigint } | Error>;
  readonly balanceReads: Array<{ portal: Address; blockNumber: bigint }> = [];
  constructor(options: {
    balances?: Record<string, bigint>;
    fpc?: Record<string, { FPC_FUNDER: Address; FPC_FUNDING_CUT: bigint } | Error>;
    finalizedBlock?: bigint;
    controllers?: Record<Address, Address>;
    errorEvent?: string;
    events?: Record<string, Array<{ args: Record<string, unknown> }>>;
    eventsByAddress?: Record<string, Record<string, Array<{ args: Record<string, unknown> }>>>;
  }) {
    this.controllers = options.controllers ?? { [NAME_REGISTRY]: CONTROLLER_A };
    this.errorEvent = options.errorEvent;
    this.events = options.events ?? {};
    this.eventsByAddress = options.eventsByAddress ?? {};
    this.finalizedBlock = options.finalizedBlock;
    this.balances = options.balances ?? {};
    this.fpc = options.fpc ?? {};
  }

  getBlock(): Promise<{ number?: bigint }> {
    return Promise.resolve({ number: this.finalizedBlock });
  }

  readContract(args: {
    address: Address;
    functionName: string;
    args?: Address[];
    blockNumber: bigint;
  }): Promise<Address | bigint> {
    if (args.functionName === 'balanceOf') {
      this.balanceReads.push({ portal: args.args![0], blockNumber: args.blockNumber });
      return Promise.resolve(this.balances[args.args![0]] ?? 0n);
    }
    if (args.functionName === 'FPC_FUNDER' || args.functionName === 'FPC_FUNDING_CUT') {
      const fpc = this.fpc[args.address];
      if (fpc === undefined || fpc instanceof Error) {
        return Promise.reject(fpc ?? new ContractFunctionZeroDataError({ functionName: args.functionName }));
      }
      return Promise.resolve(fpc[args.functionName]);
    }
    this.controllerReads.push(args.address);
    return Promise.resolve(this.controllers[args.address] ?? ZERO_ADDRESS);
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
    const addresses = Array.isArray(args.address) ? args.address : [args.address];
    const byAddress = addresses.flatMap(address =>
      (this.eventsByAddress[address]?.[eventName] ?? []).map(log => ({ address, ...log })),
    );
    const shared = (this.events[eventName] ?? []).map(log => ({ address: addresses[0], ...log }));
    return Promise.resolve(byAddress.length > 0 ? byAddress : shared);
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
    tokenVolumes: {},
    escrowBalances: {},
    escrowUnexplained: [],
    claimedWithdrawals: [],
    deferredClaims: [],
    scanned: 'none',
  };
}

function singleEntryManifest(): DeploymentManifest {
  return manifestOf([entry()]);
}

function twoEntryManifest(): DeploymentManifest {
  return manifestOf([entry(), entry({ portal: PORTAL_B, label: 'v2', nameRegistry: NAME_REGISTRY_B })]);
}
it('keeps portal volumes separate by underlying token', async () => {
  const manifest = twoEntryManifest();
  const client = new FakeEventClient({
    finalizedBlock: 105n,
    eventsByAddress: {
      [PORTAL]: {
        Deposit: [{ args: { amount: 10n } }],
        WithdrawalOrRefund: [{ args: { flow: 0, executionAmount: 5n } }],
        TipReleased: [{ args: { amount: 2n } }],
      },
      [PORTAL_B]: {
        Deposit: [{ args: { amount: 20n } }],
        WithdrawalOrRefund: [{ args: { flow: 2, executionAmount: 7n } }],
        TipReleased: [{ args: { amount: 3n } }],
      },
    },
  });
  const store = new FakeEventStore({ ...emptyState(), lastFinalizedBlock: 100n });

  const result = await updateEventStats({
    client: client as unknown as PublicClient,
    manifest,
    portalTokens: portalTokensOf(manifest, { [PORTAL_B]: OTHER_TOKEN }),
    store,
  });

  expect(result).toMatchObject({
    depositCount: 2n,
    depositVolume: 10n,
    withdrawalCount: 1n,
    withdrawalVolume: 5n,
    refundCount: 1n,
    refundVolume: 0n,
    tipReleasedCount: 2n,
    tipReleasedVolume: 2n,
    tokenVolumes: {
      [OTHER_TOKEN]: { deposit: 20n, withdrawal: 0n, refund: 7n, tipReleased: 3n },
    },
  });
});
