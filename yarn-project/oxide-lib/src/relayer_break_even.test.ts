import { depositBreakEvenBaseFee, withdrawalBreakEvenBaseFee } from './relayer_break_even.js';

const TOKEN = 10n ** 18n;
const GWEI = 10n ** 9n;
const PRICES = { tokenWeiPerEth: 3_000n * TOKEN, priorityFeeWei: GWEI / 20n };

describe('withdrawalBreakEvenBaseFee', () => {
  const withdrawal = {
    ...PRICES,
    modeledTxGas: 125_000n,
    startPriceWei: GWEI,
    maxSubsidy: 2n * TOKEN,
    subsidyBalance: 5n * TOKEN,
    relayerTip: TOKEN,
  };

  it.each([
    ['adds the subsidy cap when the tip covers the gas below the start price', {}, 7_950_000_000n],
    ['adds only the pot when the pot is below the cap', { subsidyBalance: TOKEN / 2n }, 3_950_000_000n],
    [
      'adds no subsidy when the tip is below the gas at the start price',
      { relayerTip: (3n * TOKEN) / 10n },
      750_000_000n,
    ],
    ['caps the priority fee at MAX_PRIORITY_FEE_WEI', { priorityFeeWei: GWEI }, 7_900_000_000n],
    ['is zero when the payout does not cover the priority fee', { relayerTip: 0n }, 0n],
    [
      'prices a refund flow with no tip and no start price',
      {
        modeledTxGas: 2_350_000n,
        startPriceWei: 0n,
        relayerTip: 0n,
        maxSubsidy: 10n * TOKEN,
        subsidyBalance: 10n * TOKEN,
      },
      1_368_439_716n,
    ],
  ])('%s', (_, change, expected) => {
    expect(withdrawalBreakEvenBaseFee({ ...withdrawal, ...change })).toBe(expected);
  });
});

describe('depositBreakEvenBaseFee', () => {
  const sweep = {
    ...PRICES,
    priorityFeeWei: (4n * GWEI) / 100n,
    sweepGas: 400_000n,
    sweepTip: TOKEN / 5n,
    minFee: TOKEN / 10n,
    approximateMinProfit: TOKEN / 20n,
    maxSubsidy: TOKEN,
    subsidyBalance: 10n * TOKEN,
  };

  it.each([
    ['adds the subsidy cap when the minimum profit covers the priority fee', {}, 960_000_000n],
    ['adds only the pot when the pot is below the cap', { subsidyBalance: (4n * TOKEN) / 10n }, 460_000_000n],
    ['adds no subsidy when the priority fee is above the minimum profit', { priorityFeeWei: GWEI / 20n }, 116_666_666n],
    ['adds no subsidy when the tip is below the minimum fee', { sweepTip: TOKEN / 20n }, 1_666_666n],
  ])('%s', (_, change, expected) => {
    expect(depositBreakEvenBaseFee({ ...sweep, ...change })).toBe(expected);
  });
});
