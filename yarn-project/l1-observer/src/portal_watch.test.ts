import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { parseManifest } from './deployment_manifest.js';
import { FLOW_WINDOW_BLOCKS, readPortalWatch, watchedPortals } from './portal_watch.js';

const ZERO = '0x0000000000000000000000000000000000000000' as Address;
const TOKEN = '0x0000000000000000000000000000000000000001' as Address;
const PORTAL_A = '0x0000000000000000000000000000000000000002' as Address;
const PORTAL_B = '0x0000000000000000000000000000000000000003' as Address;
const DEPOSIT_SUBSIDY = '0x0000000000000000000000000000000000000007' as Address;
const WITHDRAWAL_SUBSIDY = '0x0000000000000000000000000000000000000008' as Address;

describe('watchedPortals', () => {
  it('lists current entries with their subsidies, then remembered portals the manifest dropped', () => {
    const manifest = manifestOf([entry({ depositSubsidy: DEPOSIT_SUBSIDY, withdrawalSubsidy: ZERO })]);

    expect(
      watchedPortals(manifest, [
        { portal: PORTAL_A, label: 'v1' },
        { portal: PORTAL_B, label: 'v0' },
      ]),
    ).toEqual([
      { portal: PORTAL_A, label: 'v1', depositSubsidy: DEPOSIT_SUBSIDY },
      { portal: PORTAL_B, label: 'v0' },
    ]);
  });
});

describe('readPortalWatch', () => {
  it('reads balance, frozen flag, subsidies and net outflow for each portal at the head block', async () => {
    const client = new FakeWatchClient({
      head: 1_000n,
      balances: { [PORTAL_A]: 9_000n, [PORTAL_B]: 1n, [DEPOSIT_SUBSIDY]: 40n, [WITHDRAWAL_SUBSIDY]: 50n },
      frozen: [PORTAL_B],
      transfers: [
        { from: PORTAL_A, to: '0x00000000000000000000000000000000000000aa', value: 700n },
        { from: PORTAL_A, to: '0x00000000000000000000000000000000000000bb', value: 300n },
        { from: '0x00000000000000000000000000000000000000cc', to: PORTAL_A, value: 250n },
      ],
    });

    const result = await readPortalWatch({
      client: client as unknown as PublicClient,
      token: TOKEN,
      portals: [
        { portal: PORTAL_A, label: 'v1', depositSubsidy: DEPOSIT_SUBSIDY, withdrawalSubsidy: WITHDRAWAL_SUBSIDY },
        { portal: PORTAL_B, label: 'v0' },
      ],
    });

    expect(result).toEqual({
      blockNumber: 1_000n,
      blockTimestamp: 1_700_000_000n,
      portals: [
        {
          portal: PORTAL_A,
          label: 'v1',
          balance: 9_000n,
          frozen: false,
          netOutflow: 750n,
          depositSubsidyBalance: 40n,
          withdrawalSubsidyBalance: 50n,
        },
        { portal: PORTAL_B, label: 'v0', balance: 1n, frozen: true, netOutflow: 0n },
      ],
    });
    expect(client.logRanges.every(range => range.toBlock === 1_000n)).toBe(true);
    expect(client.logRanges.every(range => range.fromBlock === 1_000n - FLOW_WINDOW_BLOCKS + 1n)).toBe(true);
    expect(client.readBlocks.every(block => block === 1_000n)).toBe(true);
  });

  it('reports a negative net outflow when more token enters than leaves', async () => {
    const client = new FakeWatchClient({
      head: 10n,
      transfers: [{ from: '0x00000000000000000000000000000000000000cc', to: PORTAL_A, value: 5n }],
    });

    const result = await readPortalWatch({
      client: client as unknown as PublicClient,
      token: TOKEN,
      portals: [{ portal: PORTAL_A, label: 'v1' }],
    });

    expect(result.portals[0].netOutflow).toBe(-5n);
    expect(client.logRanges[0].fromBlock).toBe(0n);
  });
});

interface Transfer {
  from: Address;
  to: Address;
  value: bigint;
}

class FakeWatchClient {
  readonly logRanges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  readonly readBlocks: bigint[] = [];
  private readonly head: bigint;
  private readonly balances: Record<Address, bigint>;
  private readonly frozen: Address[];
  private readonly transfers: Transfer[];

  constructor(options: {
    head: bigint;
    balances?: Record<Address, bigint>;
    frozen?: Address[];
    transfers?: Transfer[];
  }) {
    this.head = options.head;
    this.balances = options.balances ?? {};
    this.frozen = options.frozen ?? [];
    this.transfers = options.transfers ?? [];
  }

  getBlock(): Promise<{ number: bigint; timestamp: bigint }> {
    return Promise.resolve({ number: this.head, timestamp: 1_700_000_000n });
  }

  readContract(args: {
    address: Address;
    functionName: 'balanceOf' | '$frozen';
    args?: readonly [Address];
    blockNumber: bigint;
  }): Promise<bigint | boolean> {
    this.readBlocks.push(args.blockNumber);
    if (args.functionName === '$frozen') {
      return Promise.resolve(this.frozen.includes(args.address));
    }
    return Promise.resolve(this.balances[args.args![0]] ?? 0n);
  }

  getLogs(args: {
    address: Address;
    args: { from?: Address; to?: Address };
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<Array<{ args: { value: bigint } }>> {
    this.logRanges.push({ fromBlock: args.fromBlock, toBlock: args.toBlock });
    const matches = this.transfers.filter(transfer =>
      args.args.from !== undefined ? transfer.from === args.args.from : transfer.to === args.args.to,
    );
    return Promise.resolve(matches.map(transfer => ({ args: { value: transfer.value } })));
  }
}

function manifestOf(deployments: Record<string, unknown>[]) {
  return parseManifest('https://manifests.example/dev.v4.json', { schemaVersion: '4', deployments });
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    portal: PORTAL_A,
    label: 'v1',
    chainId: '11155111',
    token: TOKEN,
    sipaFactory: '0x0000000000000000000000000000000000000004',
    accountFactory: '0x0000000000000000000000000000000000000005',
    nameRegistry: '0x0000000000000000000000000000000000000006',
    depositSubsidy: DEPOSIT_SUBSIDY,
    withdrawalSubsidy: WITHDRAWAL_SUBSIDY,
    proverSubsidy: ZERO,
    fpcFunder: ZERO,
    ...overrides,
  };
}
