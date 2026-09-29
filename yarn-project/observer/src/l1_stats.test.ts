import { describe, expect, it } from '@jest/globals';
import { type Address, type PublicClient, getContractAddress } from 'viem';

import { type DeploymentManifest, parseManifest } from './deployment_manifest.js';
import { readL1Stats } from './l1_stats.js';

const ZERO = '0x0000000000000000000000000000000000000000';
const L2_TOKEN = '0x1111111111111111111111111111111111111111111111111111111111111111';
const TOKEN = '0x0000000000000000000000000000000000000001' as Address;
const PORTAL_A = '0x0000000000000000000000000000000000000002' as Address;
const PORTAL_B = '0x0000000000000000000000000000000000000003' as Address;
const PORTAL_C = '0x0000000000000000000000000000000000000013' as Address;
const SIPA_FACTORY_A = '0x0000000000000000000000000000000000000004' as Address;
const SIPA_FACTORY_B = '0x0000000000000000000000000000000000000014' as Address;
const ACCOUNT_FACTORY_A = '0x0000000000000000000000000000000000000005' as Address;
const ACCOUNT_FACTORY_B = '0x0000000000000000000000000000000000000015' as Address;
const NAME_REGISTRY_A = '0x0000000000000000000000000000000000000006' as Address;
const NAME_REGISTRY_B = '0x0000000000000000000000000000000000000016' as Address;
const DEPOSIT_SUBSIDY_A = '0x0000000000000000000000000000000000000007' as Address;
const DEPOSIT_SUBSIDY_B = '0x0000000000000000000000000000000000000017' as Address;
const WITHDRAWAL_SUBSIDY_A = '0x0000000000000000000000000000000000000008' as Address;
const WITHDRAWAL_SUBSIDY_B = '0x0000000000000000000000000000000000000018' as Address;
const PROVER_SUBSIDY_A = '0x0000000000000000000000000000000000000028' as Address;
const PROVER_SUBSIDY_B = '0x0000000000000000000000000000000000000038' as Address;
const FPC_FUNDER_A = '0x0000000000000000000000000000000000000009' as Address;
const FPC_FUNDER_B = '0x0000000000000000000000000000000000000019' as Address;
const OTHER_TOKEN = '0x0000000000000000000000000000000000000021' as Address;

describe('readL1Stats', () => {
  it('sums balances and deployment counts over every entry at one block', async () => {
    const client = new FakeL1Client({
      balances: {
        [PORTAL_A]: 2_000_000n,
        [PORTAL_B]: 3_000_000n,
        [DEPOSIT_SUBSIDY_A]: 4_000_000n,
        [DEPOSIT_SUBSIDY_B]: 40_000_000n,
        [WITHDRAWAL_SUBSIDY_A]: 5_000_000n,
        [WITHDRAWAL_SUBSIDY_B]: 50_000_000n,
        [PROVER_SUBSIDY_A]: 7_000_000n,
        [PROVER_SUBSIDY_B]: 70_000_000n,
        [FPC_FUNDER_A]: 6_000_000n,
        [FPC_FUNDER_B]: 60_000_000n,
      },
      fpcQuotes: { [FPC_FUNDER_A]: [6_000_000n, 600_000n], [FPC_FUNDER_B]: [60_000_000n, 6_000_000n] },
      frozenPortals: [PORTAL_A],
    });

    await expect(readL1Stats(client as unknown as PublicClient, twoEntryManifest())).resolves.toEqual({
      portalBalance: 5_000_000n,
      blockNumber: 123n,
      decimals: 6,
      depositSubsidyBalance: 44_000_000n,
      deployedAccountCount: 3,
      deployedSipaCount: 5,
      fpcFunderBalance: 66_000_000n,
      fpcFunderBounty: 6_600_000n,
      frozenPortalCount: 1,
      portalCount: 2,
      proverSubsidyBalance: 77_000_000n,
      tokenSymbol: 'TST',
      withdrawalSubsidyBalance: 55_000_000n,
    });
    expect(client.blockNumbers).toHaveLength(30);
    expect(client.blockNumbers.every(blockNumber => blockNumber === 123n)).toBe(true);
  });

  it('queries nothing when the entries disagree on the token', async () => {
    const client = new FakeL1Client();
    const [first] = singleEntryManifest().deployments;
    const manifest: DeploymentManifest = {
      schemaVersion: '4',
      deployments: [first, { ...first, portal: PORTAL_B, label: 'v2', token: OTHER_TOKEN }],
    };

    await expect(readL1Stats(client as unknown as PublicClient, manifest)).rejects.toThrow(
      `disagree on token: ${PORTAL_A} has ${TOKEN}, ${PORTAL_B} has ${OTHER_TOKEN}`,
    );
    expect(client.blockNumbers).toEqual([]);
  });

  it('rejects a client connected to another chain', async () => {
    const client = new FakeL1Client({ chainId: 1 });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).rejects.toThrow(
      'L1 RPC chain ID 1 does not match manifest chain ID 11155111',
    );
  });

  it('rejects a portal that escrows another token', async () => {
    const client = new FakeL1Client({ underlying: PORTAL_B });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).rejects.toThrow(
      'does not match the manifest',
    );
  });

  it('skips a zero subsidy contract or FPC funder', async () => {
    const client = new FakeL1Client({ balances: { [ZERO]: 1_000_000n } });
    const manifest = manifest4([
      entry({ depositSubsidy: ZERO, withdrawalSubsidy: ZERO, proverSubsidy: ZERO, fpcFunder: ZERO }),
    ]);

    await expect(readL1Stats(client as unknown as PublicClient, manifest)).resolves.toMatchObject({
      depositSubsidyBalance: 0n,
      fpcFunderBalance: 0n,
      fpcFunderBounty: 0n,
      withdrawalSubsidyBalance: 0n,
      proverSubsidyBalance: 0n,
    });
  });

  it('excludes factory constructor creations from deployment counts', async () => {
    const client = new FakeL1Client({ nonces: { [SIPA_FACTORY_A]: 3, [ACCOUNT_FACTORY_A]: 2 } });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      deployedAccountCount: 0,
      deployedSipaCount: 0,
    });
  });

  it('counts each factory once when two entries share a registry generation', async () => {
    const client = new FakeL1Client();
    const manifest = manifest4([
      entry({ portal: PORTAL_A }),
      entry({ portal: PORTAL_B, label: 'v2' }),
      entry({ portal: PORTAL_C, label: 'v3', sipaFactory: SIPA_FACTORY_B, accountFactory: ACCOUNT_FACTORY_B }),
    ]);

    await expect(readL1Stats(client as unknown as PublicClient, manifest)).resolves.toMatchObject({
      deployedAccountCount: 3,
      deployedSipaCount: 5,
    });
    expect(client.nonceReads).toEqual([SIPA_FACTORY_A, SIPA_FACTORY_B, ACCOUNT_FACTORY_A, ACCOUNT_FACTORY_B]);
  });

  it('rejects a factory address that holds no contract', async () => {
    const client = new FakeL1Client({ nonces: { [ACCOUNT_FACTORY_A]: 2 } });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).rejects.toThrow(
      `factory ${SIPA_FACTORY_A} has nonce 0 at block 123 and holds no contract`,
    );
  });

  it('counts every clone of a factory that creates nothing in its constructor', async () => {
    const client = new FakeL1Client({
      nonces: { [SIPA_FACTORY_A]: 4, [ACCOUNT_FACTORY_A]: 2 },
      constructorCreations: { [SIPA_FACTORY_A]: 0, [ACCOUNT_FACTORY_A]: 1 },
    });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      deployedAccountCount: 0,
      deployedSipaCount: 3,
    });
  });

  it('reports token dust as zero', async () => {
    const client = new FakeL1Client({ balances: { [PORTAL_A]: 1n }, decimals: 18 });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      portalBalance: 0n,
    });
  });

  it('uses the token address when its symbol is unavailable', async () => {
    const client = new FakeL1Client({ tokenSymbol: new Error('symbol unavailable') });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      tokenSymbol: TOKEN,
    });
  });

  it('uses the token address when its symbol is not a short token name', async () => {
    const client = new FakeL1Client({ tokenSymbol: 'not a symbol' });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      tokenSymbol: TOKEN,
    });
  });

  it('reports a zero bounty when the FPC funder quote reverts', async () => {
    const client = new FakeL1Client({ balances: { [FPC_FUNDER_A]: 6_000_000n }, fpcQuoteError: true });

    await expect(readL1Stats(client as unknown as PublicClient, singleEntryManifest())).resolves.toMatchObject({
      fpcFunderBalance: 6_000_000n,
      fpcFunderBounty: 0n,
    });
  });
});

class FakeL1Client {
  readonly blockNumbers: bigint[] = [];
  readonly nonceReads: Address[] = [];
  private readonly balances: Record<Address, bigint>;
  private readonly chainId: number;
  private readonly decimals: number;
  private readonly fpcQuoteError: boolean;
  private readonly fpcQuotes: Record<Address, readonly [bigint, bigint]>;
  private readonly frozenPortals: Address[];
  private readonly nonces: Record<Address, number>;
  private readonly constructorCode: Set<string>;
  private readonly tokenSymbol: string | Error;
  private readonly underlying: Address;

  constructor(
    options: {
      balances?: Record<Address, bigint>;
      chainId?: number;
      decimals?: number;
      fpcQuoteError?: boolean;
      fpcQuotes?: Record<Address, readonly [bigint, bigint]>;
      frozenPortals?: Address[];
      nonces?: Record<Address, number>;
      constructorCreations?: Record<Address, number>;
      tokenSymbol?: string | Error;
      underlying?: Address;
    } = {},
  ) {
    this.balances = options.balances ?? {};
    this.chainId = options.chainId ?? 11155111;
    this.decimals = options.decimals ?? 6;
    this.fpcQuoteError = options.fpcQuoteError ?? false;
    this.fpcQuotes = options.fpcQuotes ?? {};
    this.frozenPortals = options.frozenPortals ?? [];
    this.nonces = options.nonces ?? {
      [SIPA_FACTORY_A]: 5,
      [SIPA_FACTORY_B]: 4,
      [ACCOUNT_FACTORY_A]: 4,
      [ACCOUNT_FACTORY_B]: 3,
    };
    this.constructorCode = constructorCode(
      options.constructorCreations ?? {
        [SIPA_FACTORY_A]: 2,
        [SIPA_FACTORY_B]: 0,
        [ACCOUNT_FACTORY_A]: 1,
        [ACCOUNT_FACTORY_B]: 1,
      },
    );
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
    this.nonceReads.push(args.address);
    return Promise.resolve(this.nonces[args.address] ?? 0);
  }

  getCode(args: { address: Address; blockNumber: bigint }): Promise<string | undefined> {
    this.blockNumbers.push(args.blockNumber);
    return Promise.resolve(this.constructorCode.has(args.address.toLowerCase()) ? '0x60006000fd' : undefined);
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
      return this.fpcQuoteError
        ? Promise.reject(new Error('quote reverted'))
        : Promise.resolve(this.fpcQuotes[args.address] ?? [0n, 0n]);
    }
    return Promise.resolve(this.balances[args.args![0]] ?? 0n);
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
  return manifest4([entry()]);
}

function twoEntryManifest(): DeploymentManifest {
  return manifest4([
    entry({ portal: PORTAL_A }),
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

function manifest4(deployments: Record<string, unknown>[]): DeploymentManifest {
  return parseManifest('https://manifests.example/dev.v4.json', { schemaVersion: '4', deployments });
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    portal: PORTAL_A,
    label: 'v1',
    chainId: '11155111',
    token: TOKEN,
    sipaFactory: SIPA_FACTORY_A,
    accountFactory: ACCOUNT_FACTORY_A,
    nameRegistry: NAME_REGISTRY_A,
    depositSubsidy: DEPOSIT_SUBSIDY_A,
    withdrawalSubsidy: WITHDRAWAL_SUBSIDY_A,
    proverSubsidy: PROVER_SUBSIDY_A,
    fpcFunder: FPC_FUNDER_A,
    l2Token: L2_TOKEN,
    rollupVersion: '3',
    ...overrides,
  };
}
