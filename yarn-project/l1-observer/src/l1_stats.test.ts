import { describe, expect, it } from '@jest/globals';
import { type Address, type PublicClient, getContractAddress } from 'viem';

import { type DeploymentManifest, parseManifest } from './deployment_manifest.js';
import { readL1Stats } from './l1_stats.js';
import {
  ACCOUNT_FACTORY,
  DEPOSIT_SUBSIDY,
  FPC_FUNDER,
  MANIFEST_URL,
  PORTAL,
  PROVER_SUBSIDY,
  SIPA_FACTORY,
  STABLECOIN_WITHDRAWAL_SUBSIDY,
  TOKEN,
  WITHDRAWAL_SUBSIDY,
  ZERO_ADDRESS,
  deploymentOf,
  entry,
  manifestOf,
  portalTokensOf,
  releasesDocument,
} from './test_helpers.js';

const PORTAL_B = '0x0000000000000000000000000000000000000003' as Address;
const PORTAL_C = '0x0000000000000000000000000000000000000013' as Address;
const PORTAL_D = '0x0000000000000000000000000000000000000023' as Address;
const SIPA_FACTORY_B = '0x0000000000000000000000000000000000000014' as Address;
const ACCOUNT_FACTORY_B = '0x0000000000000000000000000000000000000015' as Address;
const NAME_REGISTRY_B = '0x0000000000000000000000000000000000000016' as Address;
const DEPOSIT_SUBSIDY_B = '0x0000000000000000000000000000000000000017' as Address;
const WITHDRAWAL_SUBSIDY_B = '0x0000000000000000000000000000000000000018' as Address;
const PROVER_SUBSIDY_B = '0x0000000000000000000000000000000000000038' as Address;
const FPC_FUNDER_B = '0x0000000000000000000000000000000000000019' as Address;
const STABLECOIN_WITHDRAWAL_SUBSIDY_B = '0x0000000000000000000000000000000000000039' as Address;
const OTHER_TOKEN = '0x0000000000000000000000000000000000000021' as Address;

describe('readL1Stats', () => {
  it('sums balances and deployment counts over every entry at one block', async () => {
    const client = new FakeL1Client({
      balances: {
        [PORTAL]: 2_000_000n,
        [PORTAL_B]: 3_000_000n,
        [DEPOSIT_SUBSIDY]: 4_000_000n,
        [DEPOSIT_SUBSIDY_B]: 40_000_000n,
        [WITHDRAWAL_SUBSIDY]: 5_000_000n,
        [WITHDRAWAL_SUBSIDY_B]: 50_000_000n,
        [PROVER_SUBSIDY]: 7_000_000n,
        [PROVER_SUBSIDY_B]: 70_000_000n,
        [FPC_FUNDER]: 6_000_000n,
        [FPC_FUNDER_B]: 60_000_000n,
      },
      fpcQuotes: { [FPC_FUNDER]: [6_000_000n, 600_000n], [FPC_FUNDER_B]: [60_000_000n, 6_000_000n] },
      frozenPortals: [PORTAL],
    });

    await expect(readL1Stats(client as unknown as PublicClient, twoEntryManifest())).resolves.toEqual({
      blockNumber: 123n,
      baseFeePerGas: 7_000_000_000n,
      maxPriorityFeePerGas: 1_500_000_000n,
      deployedAccountCount: 3,
      deployedSipaCount: 5,
      frozenPortalCount: 1,
      portalCount: 2,
      tokens: [
        {
          address: TOKEN,
          decimals: 6,
          symbol: 'TST',
          portalBalance: 5_000_000n,
          depositSubsidyBalance: 44_000_000n,
          withdrawalSubsidyBalance: 55_000_000n,
          proverSubsidyBalance: 77_000_000n,
          fpcFunderBalance: 66_000_000n,
          fpcFunderBounty: 6_600_000n,
        },
      ],
      labels: [
        {
          label: 'v1',
          address: TOKEN,
          decimals: 6,
          symbol: 'TST',
          portalBalance: 2_000_000n,
          withdrawalSubsidyBalance: 5_000_000n,
          proverSubsidyBalance: 7_000_000n,
          fpcFunderBalance: 6_000_000n,
          fpcFunderBounty: 600_000n,
        },
        {
          label: 'v2',
          address: TOKEN,
          decimals: 6,
          symbol: 'TST',
          portalBalance: 3_000_000n,
          depositSubsidyBalance: 40_000_000n,
          withdrawalSubsidyBalance: 50_000_000n,
          proverSubsidyBalance: 70_000_000n,
          fpcFunderBalance: 60_000_000n,
          fpcFunderBounty: 6_000_000n,
        },
      ],
    });
    expect(client.blockNumbers.length).toBeGreaterThan(0);
    expect(client.blockNumbers.every(blockNumber => blockNumber === 123n)).toBe(true);
  });

  it('reports each balance under the token that its contract uses', async () => {
    const manifest = twoEntryManifest();
    const client = new FakeL1Client({
      balances: {
        [PORTAL]: 2_000_000n,
        [PORTAL_B]: 3_000_000n,
        [DEPOSIT_SUBSIDY]: 4_000_000n,
        [DEPOSIT_SUBSIDY_B]: 40_000_000n,
        [WITHDRAWAL_SUBSIDY]: 5_000_000n,
        [WITHDRAWAL_SUBSIDY_B]: 50_000_000n,
        [PROVER_SUBSIDY]: 7_000_000n,
        [PROVER_SUBSIDY_B]: 70_000_000n,
        [FPC_FUNDER]: 6_000_000n,
        [FPC_FUNDER_B]: 60_000_000n,
      },
      contractTokens: {
        [DEPOSIT_SUBSIDY_B]: OTHER_TOKEN,
        [PROVER_SUBSIDY_B]: OTHER_TOKEN,
      },
      tokenSymbols: { [TOKEN]: 'DAI', [OTHER_TOKEN]: 'sUSDS' },
    });

    const result = await readL1Stats(
      client as unknown as PublicClient,
      manifest,
      portalTokensOf(manifest, { [PORTAL_B]: OTHER_TOKEN }),
    );

    expect(result.tokens).toEqual([
      {
        address: TOKEN,
        decimals: 6,
        symbol: 'DAI',
        portalBalance: 2_000_000n,
        depositSubsidyBalance: 4_000_000n,
        withdrawalSubsidyBalance: 55_000_000n,
        proverSubsidyBalance: 7_000_000n,
        fpcFunderBalance: 66_000_000n,
        fpcFunderBounty: 0n,
      },
      {
        address: OTHER_TOKEN,
        decimals: 6,
        symbol: 'sUSDS',
        portalBalance: 3_000_000n,
        depositSubsidyBalance: 40_000_000n,
        withdrawalSubsidyBalance: undefined,
        proverSubsidyBalance: 70_000_000n,
        fpcFunderBalance: undefined,
        fpcFunderBounty: undefined,
      },
    ]);
  });

  it('reports a holder that two labels share under each label and counts it once in the token total', async () => {
    const manifest = manifestOf([entry(), entry({ portal: PORTAL_B, label: 'v2' })]);
    const client = new FakeL1Client({
      balances: {
        [PORTAL]: 2_000_000n,
        [PORTAL_B]: 3_000_000n,
        [DEPOSIT_SUBSIDY]: 4_000_000n,
        [WITHDRAWAL_SUBSIDY]: 5_000_000n,
        [PROVER_SUBSIDY]: 7_000_000n,
        [FPC_FUNDER]: 6_000_000n,
      },
      fpcQuotes: { [FPC_FUNDER]: [6_000_000n, 600_000n] },
    });

    const result = await readL1Stats(client as unknown as PublicClient, manifest);

    const shared = {
      address: TOKEN,
      decimals: 6,
      symbol: 'TST',
      depositSubsidyBalance: 4_000_000n,
      withdrawalSubsidyBalance: 5_000_000n,
      proverSubsidyBalance: 7_000_000n,
      fpcFunderBalance: 6_000_000n,
      fpcFunderBounty: 600_000n,
    };
    expect(result.tokens).toEqual([{ ...shared, portalBalance: 5_000_000n }]);
    expect(result.labels).toEqual([
      { ...shared, label: 'v1', portalBalance: 2_000_000n },
      { ...shared, label: 'v2', portalBalance: 3_000_000n },
    ]);
  });

  it('reports the subsidies of each label apart, so an empty subsidy of one label shows', async () => {
    const manifest = manifestOf([
      entry({ label: 'v6' }),
      entry({ portal: PORTAL_B, label: 'v6-sky', withdrawalSubsidy: WITHDRAWAL_SUBSIDY_B }),
    ]);
    const client = new FakeL1Client({
      balances: { [PORTAL]: 2_000_000n, [WITHDRAWAL_SUBSIDY]: 1_029_000_000n },
      contractTokens: { [WITHDRAWAL_SUBSIDY_B]: OTHER_TOKEN },
      tokenSymbols: { [TOKEN]: 'DAI', [OTHER_TOKEN]: 'sUSDS' },
    });

    const result = await readL1Stats(
      client as unknown as PublicClient,
      manifest,
      portalTokensOf(manifest, { [PORTAL_B]: OTHER_TOKEN }),
    );

    expect(result.tokens.map(token => [token.symbol, token.withdrawalSubsidyBalance])).toEqual([
      ['DAI', 1_029_000_000n],
      ['sUSDS', 0n],
    ]);
    expect(result.labels).toMatchObject([
      { label: 'v6', symbol: 'DAI', portalBalance: 2_000_000n, withdrawalSubsidyBalance: 1_029_000_000n },
      { label: 'v6-sky', symbol: 'DAI', portalBalance: undefined, withdrawalSubsidyBalance: undefined },
      { label: 'v6-sky', symbol: 'sUSDS', portalBalance: 0n, withdrawalSubsidyBalance: 0n },
    ]);
  });

  it('leaves out the deposit subsidy of a label only when all of its portals are frozen', async () => {
    const manifest = parseManifest(
      MANIFEST_URL,
      releasesDocument([
        deploymentOf(entry({ label: 'v5' }), entry({ label: 'v5', portal: PORTAL_C })),
        deploymentOf(
          entry({ label: 'v6', portal: PORTAL_B, depositSubsidy: DEPOSIT_SUBSIDY_B }),
          entry({ label: 'v6', portal: PORTAL_D, depositSubsidy: DEPOSIT_SUBSIDY_B }),
        ),
      ]),
    );
    const client = new FakeL1Client({
      balances: { [DEPOSIT_SUBSIDY]: 4_000_000n, [DEPOSIT_SUBSIDY_B]: 40_000_000n, [WITHDRAWAL_SUBSIDY]: 5_000_000n },
      frozenPortals: [PORTAL, PORTAL_C, PORTAL_D],
    });

    const result = await readL1Stats(client as unknown as PublicClient, manifest);

    expect(result.tokens).toMatchObject([{ depositSubsidyBalance: 44_000_000n }]);
    expect(result.labels).toMatchObject([
      { label: 'v5', depositSubsidyBalance: undefined, withdrawalSubsidyBalance: 5_000_000n },
      { label: 'v6', depositSubsidyBalance: 40_000_000n, withdrawalSubsidyBalance: 5_000_000n },
    ]);
  });

  it('reports the stablecoin withdrawal subsidy of each bridge under its label and its token', async () => {
    const manifest = manifestOf([
      entry({ stablecoinWithdrawalSubsidy: STABLECOIN_WITHDRAWAL_SUBSIDY }),
      entry({ portal: PORTAL_B, label: 'v2', stablecoinWithdrawalSubsidy: STABLECOIN_WITHDRAWAL_SUBSIDY_B }),
      entry({ portal: PORTAL_C, label: 'v3' }),
    ]);
    const client = new FakeL1Client({
      balances: { [STABLECOIN_WITHDRAWAL_SUBSIDY]: 8_000_000n, [STABLECOIN_WITHDRAWAL_SUBSIDY_B]: 80_000_000n },
    });

    const result = await readL1Stats(client as unknown as PublicClient, manifest);

    expect(result.tokens).toMatchObject([{ stablecoinWithdrawalSubsidyBalance: 88_000_000n }]);
    expect(result.labels.map(token => [token.label, token.stablecoinWithdrawalSubsidyBalance])).toEqual([
      ['v1', 8_000_000n],
      ['v2', 80_000_000n],
      ['v3', undefined],
    ]);
  });

  it('leaves out of its label a withdrawal subsidy whose caps are all zero, and keeps it in the token total', async () => {
    const manifest = manifestOf([
      entry({ stablecoinWithdrawalSubsidy: STABLECOIN_WITHDRAWAL_SUBSIDY }),
      entry({
        portal: PORTAL_B,
        label: 'v2',
        withdrawalSubsidy: WITHDRAWAL_SUBSIDY_B,
        stablecoinWithdrawalSubsidy: STABLECOIN_WITHDRAWAL_SUBSIDY_B,
      }),
    ]);
    const client = new FakeL1Client({
      balances: {
        [WITHDRAWAL_SUBSIDY]: 5_000_000n,
        [WITHDRAWAL_SUBSIDY_B]: 50_000_000n,
        [STABLECOIN_WITHDRAWAL_SUBSIDY]: 8_000_000n,
        [STABLECOIN_WITHDRAWAL_SUBSIDY_B]: 80_000_000n,
      },
      caps: {
        [WITHDRAWAL_SUBSIDY]: [0n, 0n, 0n, 0n],
        [WITHDRAWAL_SUBSIDY_B]: [0n, 0n, 0n, 1n],
        [STABLECOIN_WITHDRAWAL_SUBSIDY]: [1n],
        [STABLECOIN_WITHDRAWAL_SUBSIDY_B]: [0n],
      },
    });

    const result = await readL1Stats(client as unknown as PublicClient, manifest);

    expect(result.tokens).toMatchObject([
      { withdrawalSubsidyBalance: 55_000_000n, stablecoinWithdrawalSubsidyBalance: 88_000_000n },
    ]);
    expect(
      result.labels.map(token => [
        token.label,
        token.withdrawalSubsidyBalance,
        token.stablecoinWithdrawalSubsidyBalance,
      ]),
    ).toEqual([
      ['v1', undefined, 8_000_000n],
      ['v2', 50_000_000n, undefined],
    ]);
  });

  it('rejects a client connected to another chain', async () => {
    const client = new FakeL1Client({ chainId: 1 });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).rejects.toThrow(
      'L1 RPC chain ID 1 does not match manifest chain ID 11155111',
    );
  });

  it('skips a zero subsidy contract or FPC funder', async () => {
    const client = new FakeL1Client({ balances: { [ZERO_ADDRESS]: 1_000_000n } });
    const manifest = manifestOf([
      entry({
        depositSubsidy: ZERO_ADDRESS,
        withdrawalSubsidy: ZERO_ADDRESS,
        proverSubsidy: ZERO_ADDRESS,
        fpcFunder: ZERO_ADDRESS,
      }),
    ]);

    await expect(readL1Stats(client as unknown as PublicClient, manifest)).resolves.toMatchObject({
      tokens: [
        {
          address: TOKEN,
          depositSubsidyBalance: undefined,
          fpcFunderBalance: undefined,
          fpcFunderBounty: undefined,
          withdrawalSubsidyBalance: undefined,
          proverSubsidyBalance: undefined,
        },
      ],
    });
  });

  it('excludes factory constructor creations from deployment counts', async () => {
    const client = new FakeL1Client({ nonces: { [SIPA_FACTORY]: 3, [ACCOUNT_FACTORY]: 2 } });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      deployedAccountCount: 0,
      deployedSipaCount: 0,
    });
  });

  it('counts each factory once when two entries share a registry generation', async () => {
    const client = new FakeL1Client();
    const manifest = manifestOf([
      entry(),
      entry({ portal: PORTAL_B, label: 'v2' }),
      entry({ portal: PORTAL_C, label: 'v3', sipaFactory: SIPA_FACTORY_B, accountFactory: ACCOUNT_FACTORY_B }),
    ]);

    await expect(readL1Stats(client as unknown as PublicClient, manifest)).resolves.toMatchObject({
      deployedAccountCount: 3,
      deployedSipaCount: 5,
    });
    expect(client.nonceReads).toEqual([SIPA_FACTORY, SIPA_FACTORY_B, ACCOUNT_FACTORY, ACCOUNT_FACTORY_B]);
  });

  it('counts only the factories of entries that have them', async () => {
    const client = new FakeL1Client();
    const manifest = manifestOf([
      entry(),
      entry({ portal: PORTAL_B, label: 'v2', sipaFactory: undefined, accountFactory: undefined }),
    ]);

    await expect(readL1Stats(client as unknown as PublicClient, manifest)).resolves.toMatchObject({
      deployedAccountCount: 2,
      deployedSipaCount: 2,
    });
    expect(client.nonceReads).toEqual([SIPA_FACTORY, ACCOUNT_FACTORY]);
  });

  it('rejects a factory address that holds no contract', async () => {
    const client = new FakeL1Client({ nonces: { [ACCOUNT_FACTORY]: 2 } });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).rejects.toThrow(
      `factory ${SIPA_FACTORY} has nonce 0 at block 123 and holds no contract`,
    );
  });

  it('counts every clone of a factory that creates nothing in its constructor', async () => {
    const client = new FakeL1Client({
      nonces: { [SIPA_FACTORY]: 4, [ACCOUNT_FACTORY]: 2 },
      constructorCreations: { [SIPA_FACTORY]: 0, [ACCOUNT_FACTORY]: 1 },
    });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      deployedAccountCount: 0,
      deployedSipaCount: 3,
    });
  });

  it('reports token dust as zero', async () => {
    const client = new FakeL1Client({ balances: { [PORTAL]: 1n }, decimals: 18 });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      tokens: [{ portalBalance: 0n }],
    });
  });

  it('uses the token address when its symbol is unavailable', async () => {
    const client = new FakeL1Client({ tokenSymbol: new Error('symbol unavailable') });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      tokens: [{ symbol: TOKEN }],
    });
  });

  it('uses the token address when its symbol is not a short token name', async () => {
    const client = new FakeL1Client({ tokenSymbol: 'not a symbol' });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      tokens: [{ symbol: TOKEN }],
    });
  });

  it('reports a zero bounty when the FPC funder quote reverts', async () => {
    const client = new FakeL1Client({ balances: { [FPC_FUNDER]: 6_000_000n }, fpcQuoteError: true });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      tokens: [{ fpcFunderBalance: 6_000_000n, fpcFunderBounty: 0n }],
    });
  });

  it('omits the L1 fees when their reads fail', async () => {
    const client = new FakeL1Client({ feeReadError: true });

    const stats = await readL1Stats(client as unknown as PublicClient, singleEntryManifest());

    expect(stats.baseFeePerGas).toBeUndefined();
    expect(stats.maxPriorityFeePerGas).toBeUndefined();
    expect(stats.portalCount).toBe(1);
  });
});

class FakeL1Client {
  readonly blockNumbers: bigint[] = [];
  readonly nonceReads: Address[] = [];
  private readonly balances: Record<Address, bigint>;
  private readonly caps: Record<Address, bigint[]>;
  private readonly chainId: number;
  private readonly contractTokens: Record<Address, Address>;
  private readonly decimals: number;
  private readonly feeReadError: boolean;
  private readonly fpcQuoteError: boolean;
  private readonly fpcQuotes: Record<Address, readonly [bigint, bigint]>;
  private readonly frozenPortals: Address[];
  private readonly nonces: Record<Address, number>;
  private readonly constructorCode: Set<string>;
  private readonly tokenSymbol: string | Error;
  private readonly tokenSymbols: Record<Address, string | Error>;

  constructor(
    options: {
      balances?: Record<Address, bigint>;
      caps?: Record<Address, bigint[]>;
      chainId?: number;
      contractTokens?: Record<Address, Address>;
      decimals?: number;
      feeReadError?: boolean;
      fpcQuoteError?: boolean;
      fpcQuotes?: Record<Address, readonly [bigint, bigint]>;
      frozenPortals?: Address[];
      nonces?: Record<Address, number>;
      constructorCreations?: Record<Address, number>;
      tokenSymbol?: string | Error;
      tokenSymbols?: Record<Address, string | Error>;
    } = {},
  ) {
    this.balances = options.balances ?? {};
    this.caps = options.caps ?? {};
    this.chainId = options.chainId ?? 11155111;
    this.contractTokens = options.contractTokens ?? {};
    this.decimals = options.decimals ?? 6;
    this.feeReadError = options.feeReadError ?? false;
    this.fpcQuoteError = options.fpcQuoteError ?? false;
    this.fpcQuotes = options.fpcQuotes ?? {};
    this.frozenPortals = options.frozenPortals ?? [];
    this.nonces = options.nonces ?? {
      [SIPA_FACTORY]: 5,
      [SIPA_FACTORY_B]: 4,
      [ACCOUNT_FACTORY]: 4,
      [ACCOUNT_FACTORY_B]: 3,
    };
    this.constructorCode = constructorCode(
      options.constructorCreations ?? {
        [SIPA_FACTORY]: 2,
        [SIPA_FACTORY_B]: 0,
        [ACCOUNT_FACTORY]: 1,
        [ACCOUNT_FACTORY_B]: 1,
      },
    );
    this.tokenSymbol = options.tokenSymbol ?? 'TST';
    this.tokenSymbols = options.tokenSymbols ?? {};
  }

  getChainId(): Promise<number> {
    return Promise.resolve(this.chainId);
  }

  getBlockNumber(): Promise<bigint> {
    return Promise.resolve(123n);
  }

  getBlock(args: { blockNumber: bigint }): Promise<{ baseFeePerGas: bigint }> {
    this.blockNumbers.push(args.blockNumber);
    return this.feeReadError
      ? Promise.reject(new Error('fee read failed'))
      : Promise.resolve({ baseFeePerGas: 7_000_000_000n });
  }

  estimateMaxPriorityFeePerGas(): Promise<bigint> {
    return this.feeReadError ? Promise.reject(new Error('fee read failed')) : Promise.resolve(1_500_000_000n);
  }

  getTransactionCount(args: { address: Address; blockNumber: bigint }): Promise<number> {
    this.blockNumbers.push(args.blockNumber);
    this.nonceReads.push(args.address);
    return Promise.resolve(this.nonces[args.address] ?? 0);
  }

  getCode(args: { address: Address; blockNumber: bigint }): Promise<string | undefined> {
    this.blockNumbers.push(args.blockNumber);
    return Promise.resolve(this.constructorCode.has(args.address.toLowerCase()) ? '0x60006000fd' : undefined);
  }

  readContract(args: {
    address: Address;
    functionName:
      | 'TOKEN'
      | 'inputToken'
      | 'balanceOf'
      | 'decimals'
      | 'symbol'
      | '$frozen'
      | 'quoteBalanceAndBounty'
      | '$flowPricing'
      | '$pricing';
    args?: readonly [Address] | readonly [number];
    blockNumber: bigint;
  }): Promise<bigint | number | string | boolean | readonly [bigint, bigint]> {
    this.blockNumbers.push(args.blockNumber);
    if (args.functionName === '$flowPricing' || args.functionName === '$pricing') {
      const flow = args.functionName === '$pricing' ? 0 : (args.args![0] as number);
      return Promise.resolve([0n, this.caps[args.address]?.[flow] ?? 1n] as const);
    }
    if (args.functionName === 'TOKEN' || args.functionName === 'inputToken') {
      return Promise.resolve(this.contractTokens[args.address] ?? TOKEN);
    }
    if (args.functionName === 'decimals') {
      return Promise.resolve(this.decimals);
    }
    if (args.functionName === 'symbol') {
      const symbol = this.tokenSymbols[args.address] ?? this.tokenSymbol;
      return symbol instanceof Error ? Promise.reject(symbol) : Promise.resolve(symbol);
    }
    if (args.functionName === '$frozen') {
      return Promise.resolve(this.frozenPortals.includes(args.address));
    }
    if (args.functionName === 'quoteBalanceAndBounty') {
      return this.fpcQuoteError
        ? Promise.reject(new Error('quote reverted'))
        : Promise.resolve(this.fpcQuotes[args.address] ?? [0n, 0n]);
    }
    return Promise.resolve(this.balances[args.args![0] as Address] ?? 0n);
  }
}

function constructorCode(creations: Record<Address, number>): Set<string> {
  return new Set(
    Object.entries(creations).flatMap(([factory, count]) =>
      Array.from({ length: count }, (_, index) =>
        getContractAddress({ from: factory as Address, nonce: BigInt(index + 1), opcode: 'CREATE' }).toLowerCase(),
      ),
    ),
  );
}

function singleEntryManifest(): DeploymentManifest {
  return manifestOf([entry()]);
}

function twoEntryManifest(): DeploymentManifest {
  return manifestOf([
    entry(),
    entry({
      portal: PORTAL_B,
      label: 'v2',
      nameRegistry: NAME_REGISTRY_B,
      sipaFactory: SIPA_FACTORY_B,
      accountFactory: ACCOUNT_FACTORY_B,
      depositSubsidy: DEPOSIT_SUBSIDY_B,
      withdrawalSubsidy: WITHDRAWAL_SUBSIDY_B,
      proverSubsidy: PROVER_SUBSIDY_B,
      fpcFunder: FPC_FUNDER_B,
    }),
  ]);
}
