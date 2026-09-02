import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { type DeploymentManifest, readL1Stats } from './l1_stats.js';

const TOKEN = '0x0000000000000000000000000000000000000001' as Address;
const PORTAL_A = '0x0000000000000000000000000000000000000002' as Address;
const PORTAL_B = '0x0000000000000000000000000000000000000003' as Address;
const SIPA_FACTORY = '0x0000000000000000000000000000000000000004' as Address;
const ACCOUNT_FACTORY = '0x0000000000000000000000000000000000000005' as Address;
const ACCOUNT_REGISTRY = '0x0000000000000000000000000000000000000006' as Address;
const DEPOSIT_SUBSIDY = '0x0000000000000000000000000000000000000007' as Address;
const WITHDRAWAL_SUBSIDY = '0x0000000000000000000000000000000000000008' as Address;
const FPC_FUNDER = '0x0000000000000000000000000000000000000009' as Address;

describe('readL1Stats', () => {
  it('reads portal balances and factory deployment counts at one block', async () => {
    const client = new FakeL1Client({
      balances: {
        [PORTAL_A]: 2_000_000n,
        [PORTAL_B]: 3_000_000n,
        [DEPOSIT_SUBSIDY]: 4_000_000n,
        [WITHDRAWAL_SUBSIDY]: 5_000_000n,
        [FPC_FUNDER]: 6_000_000n,
      },
      fpcQuote: [6_000_000n, 600_000n],
      frozenPortals: [PORTAL_A],
    });

    await expect(readL1Stats(client as unknown as PublicClient, manifest())).resolves.toEqual({
      activePortalBalance: 2_000_000n,
      retiredPortalBalance: 3_000_000n,
      totalPortalBalance: 5_000_000n,
      blockNumber: 123n,
      decimals: 6,
      depositSubsidyBalance: 4_000_000n,
      deployedAccountCount: 2,
      deployedSipaCount: 2,
      fpcFunderBalance: 6_000_000n,
      fpcFunderBounty: 600_000n,
      frozenPortalCount: 1,
      portalCount: 2,
      tokenSymbol: 'TST',
      withdrawalSubsidyBalance: 5_000_000n,
    });
    expect(client.blockNumbers).toEqual([123n, 123n, 123n, 123n, 123n, 123n, 123n, 123n, 123n, 123n, 123n, 123n, 123n]);
  });

  it('rejects a client connected to another chain', async () => {
    const client = new FakeL1Client({ chainId: 1 });

    await expect(readL1Stats(client as unknown as PublicClient, manifest())).rejects.toThrow('does not match manifest');
  });

  it('rejects a portal that escrows another token', async () => {
    const client = new FakeL1Client({ underlying: PORTAL_B });

    await expect(readL1Stats(client as unknown as PublicClient, manifest())).rejects.toThrow(
      'does not match the manifest',
    );
  });

  it('returns zero when no portal is listed', async () => {
    const client = new FakeL1Client();
    const emptyManifest = manifest({ versions: {} });

    await expect(readL1Stats(client as unknown as PublicClient, emptyManifest)).resolves.toMatchObject({
      totalPortalBalance: 0n,
      portalCount: 0,
    });
  });

  it('excludes factory constructor creations from deployment counts', async () => {
    const client = new FakeL1Client({ sipaFactoryNonce: 3, accountFactoryNonce: 2 });

    await expect(readL1Stats(client as unknown as PublicClient, manifest())).resolves.toMatchObject({
      deployedAccountCount: 0,
      deployedSipaCount: 0,
    });
  });

  it('reports token dust as zero', async () => {
    const client = new FakeL1Client({ balances: { [PORTAL_B]: 1n }, decimals: 18 });

    await expect(readL1Stats(client as unknown as PublicClient, manifest())).resolves.toMatchObject({
      retiredPortalBalance: 0n,
      totalPortalBalance: 0n,
    });
  });

  it('uses the token address when its symbol is unavailable', async () => {
    const client = new FakeL1Client({ tokenSymbol: new Error('symbol unavailable') });

    await expect(readL1Stats(client as unknown as PublicClient, manifest())).resolves.toMatchObject({
      tokenSymbol: TOKEN,
    });
  });
});

class FakeL1Client {
  readonly blockNumbers: bigint[] = [];
  private readonly accountFactoryNonce: number;
  private readonly balances: Record<Address, bigint>;
  private readonly chainId: number;
  private readonly decimals: number;
  private readonly fpcQuote: readonly [bigint, bigint];
  private readonly frozenPortals: Address[];
  private readonly sipaFactoryNonce: number;
  private readonly tokenSymbol: string | Error;
  private readonly underlying: Address;

  constructor(
    options: {
      accountFactoryNonce?: number;
      balances?: Record<Address, bigint>;
      chainId?: number;
      decimals?: number;
      fpcQuote?: readonly [bigint, bigint];
      frozenPortals?: Address[];
      sipaFactoryNonce?: number;
      tokenSymbol?: string | Error;
      underlying?: Address;
    } = {},
  ) {
    this.accountFactoryNonce = options.accountFactoryNonce ?? 4;
    this.balances = options.balances ?? {};
    this.chainId = options.chainId ?? 11155111;
    this.decimals = options.decimals ?? 6;
    this.fpcQuote = options.fpcQuote ?? [0n, 0n];
    this.frozenPortals = options.frozenPortals ?? [];
    this.sipaFactoryNonce = options.sipaFactoryNonce ?? 5;
    this.tokenSymbol = options.tokenSymbol ?? 'TST';
    this.underlying = options.underlying ?? TOKEN;
  }

  getChainId(): Promise<number> {
    return Promise.resolve(this.chainId);
  }

  getBlockNumber(): Promise<bigint> {
    return Promise.resolve(123n);
  }

  getTransactionCount(args: { address: Address; blockNumber: bigint }): Promise<number> {
    this.blockNumbers.push(args.blockNumber);
    return Promise.resolve(args.address === SIPA_FACTORY ? this.sipaFactoryNonce : this.accountFactoryNonce);
  }

  readContract(args: {
    address: Address;
    functionName: 'UNDERLYING' | 'balanceOf' | 'decimals' | 'symbol' | '$frozen' | 'quoteBalanceAndBounty';
    args?: readonly [Address];
    blockNumber: bigint;
  }): Promise<bigint | number | string | boolean | readonly [bigint, bigint]> {
    this.blockNumbers.push(args.blockNumber);
    if (args.functionName === 'UNDERLYING') {
      return Promise.resolve(this.underlying);
    }
    if (args.functionName === 'decimals') {
      return Promise.resolve(this.decimals);
    }
    if (args.functionName === 'symbol') {
      return this.tokenSymbol instanceof Error ? Promise.reject(this.tokenSymbol) : Promise.resolve(this.tokenSymbol);
    }
    if (args.functionName === '$frozen') {
      return Promise.resolve(this.frozenPortals.includes(args.address));
    }
    if (args.functionName === 'quoteBalanceAndBounty') {
      return Promise.resolve(this.fpcQuote);
    }
    return Promise.resolve(this.balances[args.args![0]] ?? 0n);
  }
}

function manifest(overrides: Partial<DeploymentManifest> = {}): DeploymentManifest {
  return {
    schemaVersion: '3',
    shared: {
      chainId: '11155111',
      token: TOKEN,
      sipaFactory: SIPA_FACTORY,
      accountFactory: ACCOUNT_FACTORY,
      accountRegistry: ACCOUNT_REGISTRY,
    },
    versions: {
      v1: {
        current: {
          portal: PORTAL_A,
          depositSubsidyManager: DEPOSIT_SUBSIDY,
          withdrawalSubsidyManager: WITHDRAWAL_SUBSIDY,
          fpcFunder: FPC_FUNDER,
        },
        history: [{ portal: PORTAL_A }, { portal: PORTAL_B }],
      },
    },
    ...overrides,
  };
}
