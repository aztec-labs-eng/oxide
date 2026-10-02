import {
  DepositSIPAAbi,
  DepositSIPABytecode,
  DepositSubsidyAbi,
  DepositSubsidyBytecode,
  FPCFunderDAIAbi,
  FPCFunderDAIBytecode,
  FPCFunderTestnetAbi,
  FPCFunderTestnetBytecode,
} from '@oxide/l1-contracts/artifacts.js';

import { describe, expect, it } from '@jest/globals';
import { type Abi, type Hex, concatHex, decodeDeployData, keccak256, zeroAddress } from 'viem';

import { readDefiNetwork } from './defi_network.js';
import { CREATE2_DEPLOYER, TUPLE_NODES, type TupleInputs, predictTuple, tupleSalt } from './l1_tuple.js';

const A = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const INPUTS: TupleInputs = {
  deploymentEnv: 'staging',
  version: 'v9',
  chainId: '11155111',
  owner: A(0xf39f),
  token: A(0x6b9e),
  certManager: A(0x5a6b),
  nitroValidator: A(0x3edb),
  priceFeed: A(0x694a),
  registry: A(0xa0bf),
  rollup: A(0x1234),
  rollupVersion: 1821665230n,
  nameRegistry: A(0x7777),
  sipaFactory: A(0x8888),
  fpcBeneficiary: `0x${'ab'.repeat(32)}`,
  fpcFundingCut: 10n ** 17n,
  rate: (50_000n * 10n ** 18n) / 86_400n,
  globalLimit: 50_000n * 10n ** 18n,
  depositConfig: {
    approximateMinProfit: 10n ** 17n,
    max: 12n * 10n ** 18n,
    minFee: 25n * 10n ** 16n,
    minCreditedAmount: 0n,
    overheadGas: 0n,
  },
  pricing: {
    withdrawalSubsidyStartPriceWei: 1n,
    refundSubsidyStartPriceWei: 2n,
    maxSubsidyPerWithdrawal: 3n,
    maxSubsidyPerRefund: 4n,
    subsidyPerProverClaim: 5n,
  },
};

describe('predictTuple', () => {
  it('is a pure function of its inputs and names every node', () => {
    const a = predictTuple(INPUTS);
    const b = predictTuple({ ...INPUTS });
    expect(a.addresses).toEqual(b.addresses);
    expect(Object.keys(a.addresses).sort()).toEqual([...TUPLE_NODES].sort());
    expect(new Set(Object.values(a.addresses)).size).toBe(TUPLE_NODES.length);
  });

  it('follows the CREATE2 formula of the deterministic deployer', () => {
    const p = predictTuple(INPUTS);
    const salt = tupleSalt(INPUTS, 'operationExecutor');
    const manual = `0x${keccak256(concatHex(['0xff', CREATE2_DEPLOYER, salt, keccak256(p.initcodes.operationExecutor)])).slice(26)}`;
    expect(p.addresses.operationExecutor.toLowerCase()).toBe(manual);
  });

  it('keeps the env-scoped nodes across versions and moves the generation nodes', () => {
    const v9 = predictTuple(INPUTS).addresses;
    const v10 = predictTuple({ ...INPUTS, version: 'v10' }).addresses;
    for (const node of [
      'frozenNotes',
      'frozenDeposit',
      'unprocessedDeposit',
      'operationExecutor',
      'fpcFunder',
    ] as const) {
      expect(v10[node]).toBe(v9[node]);
    }
    for (const node of [
      'portal',
      'depositSubsidy',
      'withdrawalSubsidy',
      'proverSubsidy',
      'depositSIPAImplementation',
      'registrationSIPAImplementation',
      'updateMetadataSIPAImplementation',
    ] as const) {
      expect(v10[node]).not.toBe(v9[node]);
    }
  });

  it('moves every dependent address when an input or the env changes', () => {
    const base = predictTuple(INPUTS).addresses;
    expect(predictTuple({ ...INPUTS, deploymentEnv: 'prod' }).addresses.operationExecutor).not.toBe(
      base.operationExecutor,
    );
    const otherFeed = predictTuple({ ...INPUTS, priceFeed: A(0x9999) }).addresses;
    expect(otherFeed.fpcFunder).toBe(base.fpcFunder);
    expect(otherFeed.depositSubsidy).not.toBe(base.depositSubsidy);
    expect(otherFeed.portal).toBe(base.portal);
    const otherToken = predictTuple({ ...INPUTS, token: A(0x1111) }).addresses;
    expect(otherToken.fpcFunder).not.toBe(base.fpcFunder);
    expect(otherToken.portal).not.toBe(base.portal);
  });

  it('links each verifier against its own relations library', () => {
    const p = predictTuple(INPUTS);
    for (const [verifier, lib] of [
      ['frozenNotes', 'frozenNotesRelationsLib'],
      ['frozenDeposit', 'frozenDepositRelationsLib'],
      ['unprocessedDeposit', 'unprocessedDepositRelationsLib'],
    ] as const) {
      const code: Hex = p.initcodes[verifier];
      expect(code.toLowerCase()).toContain(p.addresses[lib].slice(2).toLowerCase());
      expect(code).not.toContain('__$');
    }
  });
});

describe('the DeFi network of the env', () => {
  const mainnet = readDefiNetwork('mainnet');
  const withDefi: TupleInputs = { ...INPUTS, token: mainnet.tokens.dai, priceFeed: mainnet.ethUsdFeed, defi: mainnet };
  const argsOf = (abi: unknown, bytecode: Hex, data: Hex) =>
    decodeDeployData({ abi: abi as Abi, bytecode, data }).args as readonly unknown[];
  const lower = (value: unknown) => String(value).toLowerCase();

  it('deploys the testnet FPC funder and SIPAs without a 3pool when the env has no DeFi network', () => {
    const p = predictTuple(INPUTS);
    expect(lower(argsOf(FPCFunderTestnetAbi, FPCFunderTestnetBytecode, p.initcodes.fpcFunder)[3])).toBe(INPUTS.token);
    expect(argsOf(DepositSIPAAbi, DepositSIPABytecode, p.initcodes.depositSIPAImplementation)[2]).toBe(zeroAddress);
    expect(argsOf(DepositSubsidyAbi, DepositSubsidyBytecode, p.initcodes.depositSubsidy)[4]).toBe(zeroAddress);
  });

  it('does not select the FPC funder by the chain id', () => {
    const p = predictTuple({ ...INPUTS, chainId: '1' });
    expect(() => argsOf(FPCFunderTestnetAbi, FPCFunderTestnetBytecode, p.initcodes.fpcFunder)).not.toThrow();
  });

  it('deploys FPCFunderDAI on the route of the network and gives the SIPAs its 3pool', () => {
    const p = predictTuple(withDefi);
    const [, , , feed, route] = argsOf(FPCFunderDAIAbi, FPCFunderDAIBytecode, p.initcodes.fpcFunder);
    expect(lower(feed)).toBe(mainnet.ethUsdFeed);
    const r = route as Record<string, unknown>;
    expect(lower(r.threePool)).toBe(mainnet.curve.threePool);
    expect(lower(r.universalRouter)).toBe(mainnet.uniswap.universalRouter);
    expect(lower(r.weth)).toBe(mainnet.tokens.weth);
    expect(r.usdcWethPoolFee).toBe(mainnet.uniswap.v3.usdcWethPoolFee);
    expect(r.feeAssetEthPoolFee).toBe(mainnet.uniswap.v4.ethFeeAssetPool.fee);
    expect(r.feeAssetEthPoolTickSpacing).toBe(mainnet.uniswap.v4.ethFeeAssetPool.tickSpacing);
    expect(lower(r.feeAssetEthPoolHooks)).toBe(mainnet.uniswap.v4.ethFeeAssetPool.hooks);
    expect(lower(argsOf(DepositSIPAAbi, DepositSIPABytecode, p.initcodes.depositSIPAImplementation)[2])).toBe(
      mainnet.curve.threePool,
    );
    expect(lower(argsOf(DepositSubsidyAbi, DepositSubsidyBytecode, p.initcodes.depositSubsidy)[4])).toBe(
      mainnet.curve.threePool,
    );
  });
});
