import { HISTORICAL_BLOCK_COUNT } from '@aztec/ethereum/l1-tx-utils';

import { MockV3AggregatorAbi } from '@oxide/l1-contracts';

import type { Address } from 'viem';

import type { RollupSetup } from '../rollup/rollup_setup.js';
import { waitForL1 } from './l1.js';
import { FEED_DECIMALS } from './price_feed_stub.js';

/**
 * Sets the base fee of the next L1 block. Later blocks derive their base fee from it: under EIP-1559 each block below
 * its gas target lowers the base fee by up to 12.5%.
 *
 * With `mine`, this also mines empty blocks so that the next L1 transactions use only `wei` and anvil's minimum tip.
 * The relayer prices gas as the base fee of the latest block plus `eth_maxPriorityFeePerGas`. Anvil answers with the
 * lowest tip paid in the latest block, and 1 gwei at least, so an empty latest block gives 1 gwei. The sequencer's
 * `L1TxUtils` takes the largest of that answer and the tips paid in the last `HISTORICAL_BLOCK_COUNT` blocks. The last
 * mined block carries `wei`, and the blocks before it pay no tips.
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
  });
  await waitForL1(l1Client, hash);
}

/**
 * The ETH/USD answer, scaled by `10**FEED_DECIMALS`, that a functional relayer suite sets before the relayer quotes:
 * a tenth of a cent per ETH. In these suites, only the relayer and the Oxide subsidies read the feed. `SwapEscrow` and
 * `FPCFunderDAI` also read it for their swap min-out, so a suite that runs them keeps a real price. At this price the
 * relayer's floor for 1M gas at a 200 gwei fee ceiling is 0.0002 tokens, so each production payout of these suites
 * clears it by at least 100 times. The smallest payout is an FPC funding bounty that has not ramped: 1 bps of 200
 * tokens, 0.02 tokens.
 */
export const FLOOR_CLEARING_ETH_USD = 10n ** BigInt(FEED_DECIMALS - 3);
