import { describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { type Address, type Hex, type PublicClient, hexToBytes, numberToHex } from 'viem';

import { priceFeedForChainId } from './eth_usd_price_feed.js';
import { SIMULATED_SENDER_BALANCE, UINT256_EXTRA_CALLDATA_GAS } from './l1_operation_quote.js';
import {
  MAX_QUOTED_USER_PAYLOAD_BYTES,
  PORTAL_WITHDRAWAL_GAS_BOUND,
  type RelayerTipPriceArgs,
  RouteNeedsPinnedGasBoundError,
  multiStepWithdrawalGasBound,
  quoteMultiStepWithdrawalTip,
  quoteRelayerTip,
  quotedRelayerTip,
  simulateMultiStepRouteGas,
} from './relayer_tip_quote.js';

const PORTAL = '0x00000000000000000000000000000000000000a1' as Address;
const EXECUTOR = '0x00000000000000000000000000000000000000e1' as Address;
const TOKEN = '0x00000000000000000000000000000000000000d1' as Address;
const OPERATION_EXECUTOR = '0x00000000000000000000000000000000000000c1' as Address;
const ETH_USD_FEED = priceFeedForChainId(1n).toString() as Address;
const EXECUTION_AMOUNT = 930n * 10n ** 18n;
const BASE_FEE = 1_500_000_000n;
const PRIORITY_FEE = 100_000_000n;
const FEE_VALUES = { maxFeePerGas: 3_100_000_000n, maxPriorityFeePerGas: PRIORITY_FEE };
const QUOTE_BLOCK = { number: 100n, gasLimit: 30_000_000n, baseFeePerGas: BASE_FEE };
const USD_PER_ETH = 3_000n * 10n ** 8n;
const PAR_TOKEN_WEI_PER_ETH = 3_000n * 10n ** 18n;
const L1_TIMESTAMP = 1_700_000_000n;
const ROUTE_GAS = 240_000n;

type SimulatedCall = { status: 'success'; gasUsed: bigint; result?: unknown } | { status: 'failure'; error: Error };

const transferred: SimulatedCall = { status: 'success', gasUsed: 51_000n, result: true };
const routeUses = (gasUsed: bigint): SimulatedCall => ({ status: 'success', gasUsed });
const reverts = (message: string): SimulatedCall => ({ status: 'failure', error: new Error(message) });

/**
 * A client whose simulations answer with `simulations`, in sequence: the transfer call and the route call of each, or
 * the error of a request that the node does not answer.
 */
function fakeClient(simulations: ([SimulatedCall, SimulatedCall] | Error)[]) {
  const answers = [...simulations];
  const simulateBlocks = jest.fn((_args: unknown) => {
    const answer = answers.shift();
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve([{ calls: answer }]);
  });
  const getBlock = jest.fn((_args: unknown) => Promise.resolve({ ...QUOTE_BLOCK, timestamp: L1_TIMESTAMP }));
  const estimateMaxPriorityFeePerGas = jest.fn(() => Promise.resolve(PRIORITY_FEE));
  const readContract = jest.fn((_args: unknown) => Promise.resolve([1n, USD_PER_ETH, 0n, L1_TIMESTAMP, 1n] as const));
  const client = { simulateBlocks, getBlock, estimateMaxPriorityFeePerGas, readContract } as unknown as PublicClient;
  const requests = () => simulateBlocks.mock.calls.map(([request]) => request as Record<string, any>);
  return { client, getBlock, requests };
}

/** A payload that carries its tip, as a route payload does. */
const payloadOf = (relayerTip: bigint): Hex => numberToHex(relayerTip, { size: 32 });

const route = {
  portal: PORTAL,
  executor: EXECUTOR,
  token: TOKEN,
  executionAmount: EXECUTION_AMOUNT,
  tipRecipient: OPERATION_EXECUTOR,
};
const simulation = { ...route, userPayload: payloadOf(7n), feeValues: FEE_VALUES, quoteBlock: QUOTE_BLOCK };

/** The tip for `gasBound` at 1.6 gwei, by default at 3,000 units of the payout token for each ETH and 50% headroom. */
const tipFor = (gasBound: bigint, { tokensPerEth = 3_000n, headroomPercent = 50n } = {}) =>
  (gasBound * 1_600_000_000n * tokensPerEth * (100n + headroomPercent) + 99n) / 100n;

describe('quotedRelayerTip', () => {
  it('is the gas bound at the base fee plus the priority fee, with the headroom', () => {
    // 400,000 gas at 1.6 gwei and 3,000 tokens for each ETH cost 1.92 tokens.
    const tip = (headroomPercent?: bigint) =>
      quotedRelayerTip(400_000n, QUOTE_BLOCK, FEE_VALUES, PAR_TOKEN_WEI_PER_ETH, headroomPercent);
    expect(tip()).toBe(2_880_000_000_000_000_000n);
    expect(tip(25n)).toBe(2_400_000_000_000_000_000n);
    expect(tip(0n)).toBe(1_920_000_000_000_000_000n);
  });

  it('rounds up', () => {
    // 1 gas at 1 wei costs 1 unit, and 1.5 units with the headroom.
    const tip = quotedRelayerTip(
      1n,
      { number: 1n, baseFeePerGas: 1n },
      { maxFeePerGas: 1n, maxPriorityFeePerGas: 0n },
      10n ** 18n,
    );
    expect(tip).toBe(2n);
  });
});

describe('quoteRelayerTip', () => {
  it('prices a pinned gas bound at the latest block, the priority fee and the ETH/USD feed, with the given headroom', async () => {
    const { client, getBlock } = fakeClient([]);
    const quote = await quoteRelayerTip(client, { gasBound: 400_000n, ethUsdFeed: ETH_USD_FEED, headroomPercent: 25n });
    expect(getBlock).toHaveBeenCalledWith({ blockTag: 'latest' });
    expect(quote).toEqual({
      relayerTip: 2_400_000_000_000_000_000n,
      minPayout: 1_920_000_000_000_000_000n,
      gasBound: 400_000n,
      baseFeePerGas: BASE_FEE,
      ...FEE_VALUES,
      usdPerEth: USD_PER_ETH,
    });
  });

  it('pays fewer units of a payout token that is worth more than one USD', async () => {
    // An sUSDS share at 1.05 USD: one ETH is worth 2,857.142857142857142858 shares.
    const quote = await quoteRelayerTip(fakeClient([]).client, {
      gasBound: 400_000n,
      ethUsdFeed: ETH_USD_FEED,
      payoutTokenPrice: { usdPerToken: 105n * 10n ** 16n, decimals: 18 },
    });
    expect(quote.minPayout).toBe(1_828_571_428_571_428_572n);
    expect(quote.relayerTip).toBe(2_742_857_142_857_142_858n);
  });
});

describe('simulateMultiStepRouteGas', () => {
  it('sends the amount to the executor and runs the route, both from the portal, then runs the route at 3/2 of its gas', async () => {
    const { client, requests } = fakeClient([
      [transferred, routeUses(ROUTE_GAS)],
      [transferred, routeUses(ROUTE_GAS)],
    ]);
    await expect(simulateMultiStepRouteGas(client, simulation)).resolves.toBe(ROUTE_GAS);

    const [measured, confirmed] = requests();
    expect(measured.blockNumber).toBe(QUOTE_BLOCK.number);
    expect(measured.validation).toBe(true);
    const [block] = measured.blocks;
    expect(block.blockOverrides).toEqual({ baseFeePerGas: BASE_FEE });
    expect(block.stateOverrides).toEqual([{ address: PORTAL, balance: SIMULATED_SENDER_BALANCE }]);
    expect(block.calls[0]).toMatchObject({
      to: TOKEN,
      functionName: 'transfer',
      args: [EXECUTOR, EXECUTION_AMOUNT],
      from: PORTAL,
      ...FEE_VALUES,
    });
    expect(block.calls[1]).toMatchObject({
      to: EXECUTOR,
      functionName: 'execute',
      args: [0, EXECUTION_AMOUNT, simulation.userPayload, OPERATION_EXECUTOR],
      from: PORTAL,
      ...FEE_VALUES,
    });
    // The two calls fit in one block of 15M gas.
    expect(block.calls[0].gas + block.calls[1].gas).toBe(15_000_000n);

    expect(confirmed.blocks[0].calls[1]).toMatchObject({ functionName: 'execute', gas: 360_000n });
  });

  it.each([
    [
      'the transfer reverts',
      [reverts('insufficient balance'), routeUses(ROUTE_GAS)],
      /cannot send .*insufficient balance/,
    ],
    [
      'the transfer returns false',
      [{ ...transferred, result: false }, routeUses(ROUTE_GAS)],
      /transfer returned false/,
    ],
    ['the route reverts', [transferred, reverts('slippage')], /route simulation failed: slippage/],
  ] as [string, [SimulatedCall, SimulatedCall], RegExp][])('throws when %s', async (_name, calls, message) => {
    const error = await simulateMultiStepRouteGas(fakeClient([calls]).client, simulation).catch(e => e);
    expect(error.message).toMatch(message);
    expect(error).not.toBeInstanceOf(RouteNeedsPinnedGasBoundError);
  });

  it('requires a pinned gas bound for a route that does not pass at 3/2 of its gas', async () => {
    const { client } = fakeClient([
      [transferred, routeUses(ROUTE_GAS)],
      [transferred, reverts('out of gas')],
    ]);
    const error = await simulateMultiStepRouteGas(client, simulation).catch(e => e);
    expect(error).toBeInstanceOf(RouteNeedsPinnedGasBoundError);
    expect(error.cause.message).toMatch(/out of gas/);
  });

  it('gives the error of the node when the run at 3/2 of the gas gets no answer', async () => {
    const { client } = fakeClient([[transferred, routeUses(ROUTE_GAS)], new Error('request timed out')]);
    const error = await simulateMultiStepRouteGas(client, simulation).catch(e => e);
    expect(error.message).toBe('request timed out');
  });
});

describe('multiStepWithdrawalGasBound', () => {
  const payloadOfLength = (bytes: number): Hex => `0x${'ff'.repeat(bytes)}`;

  it('adds the pinned gas outside the route, for a payload up to the pinned length', () => {
    expect(multiStepWithdrawalGasBound(ROUTE_GAS, payloadOfLength(MAX_QUOTED_USER_PAYLOAD_BYTES))).toBe(
      ROUTE_GAS + PORTAL_WITHDRAWAL_GAS_BOUND,
    );
    expect(() => multiStepWithdrawalGasBound(ROUTE_GAS, payloadOfLength(MAX_QUOTED_USER_PAYLOAD_BYTES + 1))).toThrow(
      RouteNeedsPinnedGasBoundError,
    );
  });

  it('has the constants that the forge bound check measures', () => {
    const source = readFileSync(
      new URL('../../../l1-contracts/test/fork/MultiStepWithdrawalGasBound.fork.t.sol', import.meta.url),
      'utf8',
    );
    const pinned = (name: string) => {
      const match = source.match(new RegExp(`uint256 internal constant ${name} = ([\\d_]+);`));
      return BigInt(match![1].replaceAll('_', ''));
    };
    expect(pinned('PORTAL_WITHDRAWAL_GAS_BOUND')).toBe(PORTAL_WITHDRAWAL_GAS_BOUND);
    expect(pinned('MAX_QUOTED_USER_PAYLOAD_BYTES')).toBe(BigInt(MAX_QUOTED_USER_PAYLOAD_BYTES));
  });
});

describe('quoteMultiStepWithdrawalTip', () => {
  const quote = (
    client: PublicClient,
    buildUserPayload: (relayerTip: bigint) => Hex | Uint8Array,
    prices: Pick<RelayerTipPriceArgs, 'payoutTokenPrice' | 'headroomPercent'> = {},
  ) => quoteMultiStepWithdrawalTip(client, { ...route, ethUsdFeed: ETH_USD_FEED, buildUserPayload, ...prices });
  const boundOf = (routeGas: bigint) => routeGas + PORTAL_WITHDRAWAL_GAS_BOUND;
  /** The simulation of one payload, and its confirmation at 3/2 of the gas. */
  const passes = (routeGas: bigint): [SimulatedCall, SimulatedCall][] => [
    [transferred, routeUses(routeGas)],
    [transferred, routeUses(routeGas)],
  ];

  it('returns the payload of the quoted tip, which it simulated last, as hex', async () => {
    const { client, requests } = fakeClient([[transferred, routeUses(ROUTE_GAS)], ...passes(ROUTE_GAS)]);
    // The builder gives bytes, as the multi-step withdrawal builder does.
    const buildUserPayload = jest.fn((relayerTip: bigint) => hexToBytes(payloadOf(relayerTip)));
    const result = await quote(client, buildUserPayload);

    // The tip also pays for a tip word with more nonzero bytes than the placeholder has.
    const relayerTip = tipFor(boundOf(ROUTE_GAS) + UINT256_EXTRA_CALLDATA_GAS);
    expect(buildUserPayload.mock.calls).toEqual([[1n], [relayerTip]]);
    expect(result).toEqual({
      relayerTip,
      userPayload: payloadOf(relayerTip),
      routeGas: ROUTE_GAS,
      gasBound: boundOf(ROUTE_GAS),
      minPayout: boundOf(ROUTE_GAS) * 1_600_000_000n * 3_000n,
      baseFeePerGas: BASE_FEE,
      ...FEE_VALUES,
      usdPerEth: USD_PER_ETH,
    });
    expect(requests().map(request => request.blocks[0].calls[1].args[2])).toEqual([
      payloadOf(1n),
      payloadOf(relayerTip),
      payloadOf(relayerTip),
    ]);
  });

  it('quotes again while the payload of the tip uses more gas than the tip pays for, up to three payloads, at the given token price and headroom', async () => {
    const moreGas = ROUTE_GAS + 50_000n;
    const mostGas = ROUTE_GAS + 100_000n;
    const { client } = fakeClient([
      [transferred, routeUses(ROUTE_GAS)],
      ...passes(moreGas),
      ...passes(mostGas),
      ...passes(mostGas),
    ]);
    const buildUserPayload = jest.fn(payloadOf);
    // A payout token worth 2 USD: one ETH is worth 1,500 units.
    const result = await quote(client, buildUserPayload, {
      payoutTokenPrice: { usdPerToken: 2n * 10n ** 18n, decimals: 18 },
      headroomPercent: 25n,
    });

    const tipAt = (routeGas: bigint) =>
      tipFor(boundOf(routeGas) + UINT256_EXTRA_CALLDATA_GAS, { tokensPerEth: 1_500n, headroomPercent: 25n });
    const relayerTip = tipAt(mostGas);
    expect(buildUserPayload.mock.calls).toEqual([[1n], [tipAt(ROUTE_GAS)], [tipAt(moreGas)], [relayerTip]]);
    expect(result).toMatchObject({ relayerTip, userPayload: payloadOf(relayerTip), routeGas: mostGas });
  });

  it('requires a pinned gas bound for a payload above the pinned length, before a simulation', async () => {
    const { client, requests } = fakeClient([]);
    const tooLong: Hex = `0x${'ff'.repeat(MAX_QUOTED_USER_PAYLOAD_BYTES + 1)}`;
    await expect(quote(client, () => tooLong)).rejects.toThrow(RouteNeedsPinnedGasBoundError);
    expect(requests()).toHaveLength(0);
  });

  it('requires a pinned gas bound when the gas rises with each of three tips', async () => {
    const { client, requests } = fakeClient([
      [transferred, routeUses(ROUTE_GAS)],
      ...passes(ROUTE_GAS + 50_000n),
      ...passes(ROUTE_GAS + 100_000n),
      ...passes(ROUTE_GAS + 150_000n),
    ]);
    await expect(quote(client, payloadOf)).rejects.toThrow(RouteNeedsPinnedGasBoundError);
    // The placeholder payload, then three payloads with their confirmations.
    expect(requests()).toHaveLength(7);
  });
});
