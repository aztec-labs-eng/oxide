import { HISTORICAL_BLOCK_COUNT } from '@aztec/ethereum/l1-tx-utils';

import { MockV3AggregatorAbi } from '@oxide/l1-contracts';

import type { Address } from 'viem';

import type { RollupSetup } from '../rollup/rollup_setup.js';
import { waitForL1 } from './l1.js';

/**
 * Sets the base fee of the next L1 block. Later blocks derive their base fee from it: under EIP-1559 each block below
 * its gas target lowers the base fee by up to 12.5%.
 *
 * With `mine`, this also mines empty blocks so that the relayer's next quote uses only `wei` and anvil's suggested
 * tip. The relayer prices gas as the base fee of the latest block plus a tip, and the tip is the largest of anvil's
 * suggestion and the tips paid in the last `HISTORICAL_BLOCK_COUNT` blocks. The last mined block carries `wei`, and
 * the blocks before it pay no tips.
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
