import { describe, expect, it } from '@jest/globals';
import { type Address, type PublicClient, getAddress } from 'viem';

import { parseManifest } from './deployment_manifest.js';
import { emptyProtocolEventCounts, scanProtocolEvents } from './protocol_events.js';

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const TOKEN = '0x0000000000000000000000000000000000000001' as Address;
const PORTAL = '0x0000000000000000000000000000000000000002' as Address;
const DEPOSIT_SUBSIDY = '0x0000000000000000000000000000000000000007' as Address;
const SUBSIDY_OWNER = getAddress('0x00000000000000000000000000000000000000f0');
const REGISTRAR = '0x00000000000000000000000000000000000000a7' as Address;
const STRANGER = '0x00000000000000000000000000000000000000bd' as Address;
const SWAP_FACTORY = '0x000000000000000000000000000000000000005f' as Address;
const RANGE = { fromBlock: 101n, toBlock: 105n };

describe('scanProtocolEvents', () => {
  it('splits TEE registrations by sender against the manifest registrar', async () => {
    const client = new FakeClient({
      logs: { TEEAdded: [{ transactionHash: '0x01' }, { transactionHash: '0x02' }, { transactionHash: '0x03' }] },
      senders: { '0x01': REGISTRAR, '0x02': STRANGER, '0x03': REGISTRAR },
    });

    const counts = await scanProtocolEvents(
      client as unknown as PublicClient,
      manifestOf({ registrarAddress: REGISTRAR }),
      {
        portals: [PORTAL],
        range: RANGE,
      },
    );

    expect(counts).toMatchObject({ ['tee_added_registrar']: 2, ['tee_added_other']: 1, ['tee_added_unverified']: 0 });
  });

  it('marks TEE registrations unverified when the manifest names no registrar', async () => {
    const client = new FakeClient({ logs: { TEEAdded: [{ transactionHash: '0x01' }] }, senders: { '0x01': STRANGER } });

    const counts = await scanProtocolEvents(client as unknown as PublicClient, manifestOf(), {
      portals: [PORTAL],
      range: RANGE,
    });

    expect(counts).toMatchObject({ ['tee_added_unverified']: 1, ['tee_added_other']: 0 });
  });

  it('counts admin, defund, swap and funding events', async () => {
    const client = new FakeClient({
      logs: {
        TEEPcr0Approved: [{}],
        Frozen: [{}],
        OwnershipTransferred: [{}, {}],
        ResolverUpdated: [{}],
        ImplementationBlessed: [{}],
        DepositConfigSet: [{}],
        Transfer: [{}],
        SwapEscrowExecuted: [{}, {}],
        SwapEscrowRecovered: [{}],
        Funded: [{}],
      },
    });

    const counts = await scanProtocolEvents(
      client as unknown as PublicClient,
      manifestOf({ swapEscrowFactory: SWAP_FACTORY }),
      { portals: [PORTAL], range: RANGE },
    );

    expect(counts).toEqual({
      ...emptyProtocolEventCounts(),
      ['tee_pcr0_approved']: 1,
      ['portal_frozen']: 1,
      ['ownership_transferred']: 2,
      ['registry_admin_changed']: 1,
      ['implementation_blessed']: 1,
      ['deposit_config_set']: 1,
      ['subsidy_defunded']: 1,
      ['swap_escrow_executed']: 2,
      ['swap_escrow_recovered']: 1,
      ['fpc_funded']: 1,
    });
    const defund = client.requests.find(request => request.event === 'Transfer');
    expect(defund).toMatchObject({ address: [TOKEN], args: { from: DEPOSIT_SUBSIDY, to: SUBSIDY_OWNER } });
    expect(client.requests.every(request => request.fromBlock === 101n && request.toBlock === 105n)).toBe(true);
  });

  it('skips the swap scan when the manifest names no swap escrow factory', async () => {
    const client = new FakeClient({ logs: { SwapEscrowRecovered: [{}] } });

    const counts = await scanProtocolEvents(client as unknown as PublicClient, manifestOf(), {
      portals: [PORTAL],
      range: RANGE,
    });

    expect(counts['swap_escrow_recovered']).toBe(0);
    expect(client.requests.some(request => request.event.startsWith('SwapEscrow'))).toBe(false);
  });
});

class FakeClient {
  readonly requests: Array<{
    address?: Address[];
    event: string;
    args?: Record<string, unknown>;
    fromBlock: bigint;
    toBlock: bigint;
  }> = [];
  private readonly logs: Record<string, Array<{ transactionHash?: string }>>;
  private readonly senders: Record<string, Address>;

  constructor(options: {
    logs?: Record<string, Array<{ transactionHash?: string }>>;
    senders?: Record<string, Address>;
  }) {
    this.logs = options.logs ?? {};
    this.senders = options.senders ?? {};
  }

  getLogs(args: {
    address?: Address[];
    event: { name: string };
    args?: Record<string, unknown>;
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<Array<{ transactionHash?: string }>> {
    this.requests.push({ ...args, event: args.event.name });
    return Promise.resolve(this.logs[args.event.name] ?? []);
  }

  getTransaction(args: { hash: string }): Promise<{ from: Address }> {
    return Promise.resolve({ from: this.senders[args.hash] });
  }

  readContract(): Promise<Address> {
    return Promise.resolve(SUBSIDY_OWNER);
  }
}

function manifestOf(overrides: Record<string, unknown> = {}) {
  return parseManifest('https://manifests.example/dev.v4.json', {
    schemaVersion: '4',
    deployments: [
      {
        portal: PORTAL,
        label: 'v1',
        chainId: '11155111',
        token: TOKEN,
        sipaFactory: '0x0000000000000000000000000000000000000004',
        accountFactory: '0x0000000000000000000000000000000000000005',
        nameRegistry: '0x0000000000000000000000000000000000000006',
        depositSubsidy: DEPOSIT_SUBSIDY,
        withdrawalSubsidy: ZERO,
        proverSubsidy: ZERO,
        fpcFunder: '0x000000000000000000000000000000000000000a',
        ...overrides,
      },
    ],
  });
}
