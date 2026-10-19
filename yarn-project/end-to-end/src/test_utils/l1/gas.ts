import { HISTORICAL_BLOCK_COUNT } from '@aztec-labs/ethereum/l1-tx-utils';
import { sleep } from '@aztec-labs/foundation/sleep';

import { MockV3AggregatorAbi } from '@oxide/l1-contracts';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import type { Address } from 'viem';

import type { RollupSetup } from '../rollup/rollup_setup.js';
import { waitForL1 } from './l1.js';
import { FEED_DECIMALS } from './price_feed_stub.js';

/**
 * Sets the base fee of the next L1 block. Later blocks derive their base fee from it: under EIP-1559 each block below
 * its gas target lowers the base fee by up to 12.5%.
 *
 * With `mine`, this also mines empty blocks so that the next L1 transactions use only `wei` and anvil's minimum tip.
 * The relayer prices gas as the base fee of the latest block plus `eth_maxPriorityFeePerGas`, capped at
 * `MAX_PRIORITY_FEE_WEI`. Anvil answers with the lowest tip paid in the latest block, and
 * {@link QUIET_PRIORITY_FEE_PER_GAS} at least, so an empty latest block gives that tip. The sequencer's `L1TxUtils` takes the largest of that answer and the tips paid in the last
 * `HISTORICAL_BLOCK_COUNT` blocks. The last mined block carries `wei`, and the blocks before it pay no tips.
 */
export async function setNextL1BaseFee(
  rollupSetup: RollupSetup,
  wei: bigint,
  opts: { mine?: boolean } = {},
): Promise<void> {
  const { eth } = rollupSetup.context.cheatCodes;
  if (opts.mine) {
    await eth.mine(HISTORICAL_BLOCK_COUNT - 1);
  }
  await eth.setNextBlockBaseFeePerGas(wei);
  if (opts.mine) {
    await eth.evmMine();
  }
}

/** Anvil's `eth_maxPriorityFeePerGas` when the latest block pays no tips, as on a quiet mainnet: 1 gwei. */
export const QUIET_PRIORITY_FEE_PER_GAS = 10n ** 9n;

/**
 * The tip that the relayer bids on {@link QUIET_PRIORITY_FEE_PER_GAS}: the quiet tip capped at `MAX_PRIORITY_FEE_WEI`,
 * the most priority fee that the Oxide subsidies pay for.
 */
export const RELAYER_QUIET_PRIORITY_FEE_PER_GAS =
  QUIET_PRIORITY_FEE_PER_GAS < MAX_PRIORITY_FEE_WEI ? QUIET_PRIORITY_FEE_PER_GAS : MAX_PRIORITY_FEE_WEI;

/** How often `holdL1BaseFee` looks for a new L1 block. */
const HOLD_POLL_MS = 100;
/** How far `rise` and `fall` move the base fee from where they start, at most. */
const MAX_STEP_FACTOR = 16n;

/** How `holdL1BaseFee` sets each new block's base fee: at the held fee, or one EIP-1559 step from the block before. */
export type L1BaseFeeStep = 'hold' | 'rise' | 'fall';

/**
 * Pins the base fee of each new L1 block while the sequencer, the prover and the relayer keep sending, until the
 * returned function is called. `hold` keeps each block at `wei`. `rise` and `fall` start at `wei` and put each block one
 * EIP-1559 step (12.5%) above or below the block before it, so a tx quoted on the latest block lands one step away.
 * They stop moving at `MAX_STEP_FACTOR` times or one `MAX_STEP_FACTOR`-th of `wei`.
 *
 * Each block is pinned once the block before it is mined. A block mined within one poll of the block before it gets
 * the base fee that EIP-1559 derives instead.
 */
export async function holdL1BaseFee(
  rollupSetup: RollupSetup,
  wei: bigint,
  { step = 'hold' }: { step?: L1BaseFeeStep } = {},
): Promise<() => Promise<void>> {
  const { eth } = rollupSetup.context.cheatCodes;
  const { l1Client } = rollupSetup.context.deployL1ContractsValues;
  const nextOf = (latest: bigint): bigint => {
    switch (step) {
      case 'hold':
        return wei;
      case 'rise': {
        const next = (latest * 9n) / 8n;
        return next > wei * MAX_STEP_FACTOR ? latest : next;
      }
      case 'fall': {
        const next = (latest * 7n) / 8n;
        return next < wei / MAX_STEP_FACTOR ? latest : next;
      }
    }
  };
  // `rpcCall` pins the fee without the cheat codes' log line for each block.
  const pin = (fee: bigint) => eth.rpcCall('anvil_setNextBlockBaseFeePerGas', [fee.toString()]);

  // Read before the first pin, so a block mined right after the pin still counts as new and the next one is pinned.
  let lastBlock = await l1Client.getBlockNumber({ cacheTime: 0 });
  await pin(wei);
  // A block mined before the first pin took effect does not carry `wei`, so `rise` and `fall` start from the next one.
  let started = false;
  let stopped = false;
  const holding = (async () => {
    while (!stopped) {
      const latest = await l1Client.getBlock({ blockTag: 'latest' });
      if (latest.number !== lastBlock) {
        lastBlock = latest.number;
        started ||= latest.baseFeePerGas === wei;
        await pin(started ? nextOf(latest.baseFeePerGas!) : wei);
      }
      await sleep(HOLD_POLL_MS);
    }
  })();
  // A failed poll surfaces when the caller stops the hold.
  holding.catch(() => {});
  return async () => {
    stopped = true;
    await holding;
    // The next block continues from the latest one, so a sender that quoted the latest block is not priced out.
    const latest = await l1Client.getBlock({ blockTag: 'latest' });
    await pin(latest.baseFeePerGas!);
  };
}

/**
 * The fees of a test tx that must land while a base fee is pinned: a cap above any base fee a test pins, and no tip.
 * The tx adds nothing to the tip history the relayer's priority fee reads, and it lands even when the next block's base
 * fee is pinned above the latest one.
 */
export const PINNED_BASE_FEE_TX_FEES = { maxFeePerGas: 1_000n * 10n ** 9n, maxPriorityFeePerGas: 0n };

/**
 * Sets the answer of the ETH/USD feed stub at `rollupSetup.priceFeed`, scaled by `10**FEED_DECIMALS`. The relayer reads
 * the feed on every quote, so the next quote uses `answer`.
 */
export async function setEthUsdPrice(rollupSetup: RollupSetup, answer: bigint): Promise<void> {
  const { l1Client } = rollupSetup.context.deployL1ContractsValues;
  const hash = await l1Client.writeContract({
    address: rollupSetup.priceFeed.toString() as Address,
    abi: MockV3AggregatorAbi,
    functionName: 'setAnswer',
    args: [answer],
    ...PINNED_BASE_FEE_TX_FEES,
  });
  await waitForL1(l1Client, hash);
}

/**
 * The ETH/USD answer, scaled by `10**FEED_DECIMALS`, that a functional relayer suite sets before the relayer quotes:
 * a tenth of a cent per ETH. In these suites, only the relayer and the Oxide subsidies read the feed. `SwapExecutor`,
 * `SwapEscrow` and `FPCFunderDAI` also read it for their swap min-out, so a suite that runs them keeps a real price. At this price the
 * relayer's floor for 1M gas at a 200 gwei fee ceiling is 0.0002 tokens, so each production payout of these suites
 * clears it by at least 100 times. The smallest payout is an FPC funding bounty that has not ramped: 1 bps of 200
 * tokens, 0.02 tokens.
 */
export const FLOOR_CLEARING_ETH_USD = 10n ** BigInt(FEED_DECIMALS - 3);
