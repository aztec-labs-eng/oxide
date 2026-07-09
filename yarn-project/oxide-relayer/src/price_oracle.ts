import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { PriceOracle } from '@atlatl/atlatl-js/withdrawal_processor';

function multiplierToBps(multiplier: number): bigint {
  return BigInt(Math.round(multiplier * 10_000));
}

/**
 * V1 price oracle shared by deposit and withdrawal profitability.
 *
 * TODO: wire a real token/ETH price feed and relayer min-profit policy.
 */
export function createPriceOracle(l1Client: ViemClient, gasSafetyMultiplier: number): PriceOracle {
  const gasBps = multiplierToBps(gasSafetyMultiplier);

  return {
    getGasCost: async (gas: bigint): Promise<bigint> => {
      const gasPrice = await l1Client.getGasPrice();
      return (gas * gasPrice * gasBps) / 10_000n;
    },
    getBaseFee: async (): Promise<bigint> => (await l1Client.getBlock()).baseFeePerGas ?? 0n,
    getNativeTokenPrice: (value: bigint): Promise<bigint> => Promise.resolve(value),
    getTokenPrice: (_token: EthAddress, value: bigint): Promise<bigint> => Promise.resolve(value),
  };
}
