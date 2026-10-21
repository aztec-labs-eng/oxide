import { MAX_PRIORITY_FEE_WEI } from './oxide_constants.gen.js';
import {
  type DepositBreakEvenInput,
  MAX_FEE_HEADROOM_PERCENT,
  type WithdrawalBreakEvenInput,
  depositBreakEvenBaseFee,
  withdrawalBreakEvenBaseFee,
} from './relayer_break_even.js';

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const PRICES = { tokenWeiPerEth: 3_000n * E18, priorityFeeWei: GWEI / 20n, legacyExecutor: false };

const min = (...values: bigint[]) => values.reduce((a, b) => (a < b ? a : b));
const priority = (input: WithdrawalBreakEvenInput | DepositBreakEvenInput) =>
  min(input.priorityFeeWei, MAX_PRIORITY_FEE_WEI);
const relayerCost = (input: WithdrawalBreakEvenInput | DepositBreakEvenInput, gas: bigint, baseFee: bigint) => {
  const ceiling = input.legacyExecutor ? (baseFee * (100n + MAX_FEE_HEADROOM_PERCENT)) / 100n : baseFee;
  return (gas * (ceiling + priority(input)) * input.tokenWeiPerEth + E18 - 1n) / E18;
};

function withdrawalProfitable(input: WithdrawalBreakEvenInput, baseFee: bigint): boolean {
  const gasPrice = baseFee + priority(input);
  const { modeledTxGas: gas, startPriceWei, tokenWeiPerEth } = input;
  const quoted = gasPrice <= startPriceWei ? 0n : (gas * (gasPrice - startPriceWei) * tokenWeiPerEth) / E18;
  const payout = input.relayerTip + min(quoted, input.maxSubsidy, input.subsidyBalance);
  return payout >= relayerCost(input, gas, baseFee);
}

function depositProfitable(input: DepositBreakEvenInput, baseFee: bigint): boolean {
  const { sweepGas: gas, sweepTip: fee, tokenWeiPerEth } = input;
  const minPayout = (gas * baseFee * tokenWeiPerEth) / E18 + input.approximateMinProfit;
  const subsidy =
    fee < input.minFee || minPayout <= fee ? 0n : min(minPayout - fee, input.maxSubsidy, input.subsidyBalance);
  return fee + subsidy >= relayerCost(input, gas, baseFee);
}

function expectBreakEven(profitable: (baseFee: bigint) => boolean, breakEven: bigint, expected: bigint): void {
  expect(breakEven).toBe(expected);
  expect(profitable(breakEven)).toBe(breakEven > 0n || profitable(0n));
  expect(profitable(breakEven + 1n)).toBe(false);
}

describe('withdrawalBreakEvenBaseFee', () => {
  const withdrawal = {
    ...PRICES,
    modeledTxGas: 125_000n,
    startPriceWei: GWEI,
    maxSubsidy: 2n * E18,
    subsidyBalance: 5n * E18,
    relayerTip: E18,
  };
  const refund = { startPriceWei: 0n, relayerTip: 0n };

  it.each([
    ['withdrawal: subsidy at its cap', {}, 7_950_000_000n],
    ['withdrawal: subsidy at the pot below its cap', { subsidyBalance: E18 / 2n }, 3_950_000_000n],
    ['withdrawal: tip below the gas at the start price', { relayerTip: (3n * E18) / 10n }, 750_000_000n],
    ['withdrawal: priority fee above MAX_PRIORITY_FEE_WEI', { priorityFeeWei: GWEI }, 7_900_000_000n],
    ['withdrawal: no tip', { relayerTip: 0n }, 0n],
    ['frozen notes refund', { ...refund, modeledTxGas: 2_350_000n }, 233_687_943n],
    ['frozen deposit refund', { ...refund, modeledTxGas: 2_245_000n }, 246_956_198n],
    ['unprocessed deposit refund', { ...refund, modeledTxGas: 2_270_000n }, 243_685_756n],
    ['withdrawal: no subsidy', { maxSubsidy: 0n }, 2_616_666_666n],
    ['legacy withdrawal: subsidy below its cap', { legacyExecutor: true }, 1_666_666_666n],
    ['legacy withdrawal: subsidy at its cap', { legacyExecutor: true, maxSubsidy: E18 / 10n }, 1_441_666_666n],
    [
      'legacy withdrawal: tip below the gas at the start price',
      { legacyExecutor: true, relayerTip: E18 / 4n },
      308_333_333n,
    ],
    ['legacy frozen notes refund: no tip', { ...refund, legacyExecutor: true, modeledTxGas: 2_350_000n }, 0n],
  ])('%s', (_, change, expected) => {
    const input = { ...withdrawal, ...change };
    expectBreakEven(b => withdrawalProfitable(input, b), withdrawalBreakEvenBaseFee(input), expected);
  });
  it('frozen notes refund at a fractional price: the payout is at most 1 base unit short', () => {
    const input = { ...withdrawal, ...refund, modeledTxGas: 2_350_000n, tokenWeiPerEth: 3_000n * E18 + 10n ** 10n };
    const breakEven = withdrawalBreakEvenBaseFee(input);
    expect(breakEven).toBe(233_687_943n);
    expect(withdrawalProfitable(input, breakEven)).toBe(false);
    expect(withdrawalProfitable({ ...input, relayerTip: 1n }, breakEven)).toBe(true);
    expect(withdrawalProfitable(input, breakEven + 1n)).toBe(false);
  });
});

describe('depositBreakEvenBaseFee', () => {
  const sweep = {
    ...PRICES,
    priorityFeeWei: GWEI / 100n,
    sweepGas: 354_000n,
    sweepTip: E18 / 5n,
    minFee: E18 / 10n,
    approximateMinProfit: E18 / 20n,
    maxSubsidy: E18,
    subsidyBalance: 10n * E18,
  };
  const legacyProfit = { sweepTip: E18 / 10n, approximateMinProfit: E18 / 5n };

  it.each([
    ['deposit: subsidy at its cap', {}, 1_119_943_502n],
    ['registration: subsidy at its cap', { sweepGas: 894_000n }, 437_427_293n],
    ['update metadata: subsidy at its cap', { sweepGas: 694_000n }, 566_368_876n],
    ['user op: subsidy at its cap', { sweepGas: 824_000n }, 475_436_893n],
    ['deposit: subsidy at the pot below its cap', { subsidyBalance: (4n * E18) / 10n }, 554_971_751n],
    ['deposit: priority fee above the minimum profit', { priorityFeeWei: GWEI / 20n }, 138_323_917n],
    ['deposit: tip below the minimum fee', { sweepTip: E18 / 20n }, 37_080_979n],
    ['legacy deposit: the tip pays more than the subsidy', { legacyExecutor: true }, 89_161_958n],
    ['legacy deposit: subsidy below its cap', { legacyExecutor: true, ...legacyProfit }, 178_323_917n],
    [
      'legacy deposit: minimum profit below the priority fee',
      { legacyExecutor: true, sweepGas: 3_540_000n },
      4_416_195n,
    ],
  ])('%s', (_, change, expected) => {
    const input = { ...sweep, ...change };
    expectBreakEven(b => depositProfitable(input, b), depositBreakEvenBaseFee(input), expected);
  });
});
