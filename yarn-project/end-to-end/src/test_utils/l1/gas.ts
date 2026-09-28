import type { RollupSetup } from '../rollup/rollup_setup.js';

/**
 * Sets the base fee of the next L1 block. Later blocks derive their base fee from it: under EIP-1559 each block below
 * its gas target lowers the base fee by up to 12.5%.
 */
export async function setNextL1BaseFee(rollupSetup: RollupSetup, wei: bigint): Promise<void> {
  await rollupSetup.context.cheatCodes.eth.setNextBlockBaseFeePerGas(wei);
}
