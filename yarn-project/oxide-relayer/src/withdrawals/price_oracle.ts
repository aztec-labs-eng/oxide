import type { ViemPublicClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { PriceOracle } from '@atlatl/atlatl-js/withdrawal_processor/index.js';

function multiplierToBps(multiplier: number): bigint {
  return BigInt(Math.round(multiplier * 10_000));
}

/**
 * V1 withdrawal profitability oracle,
 *
 * TODO: wire a real token/ETH price feed and relayer min-profit policy.
 */
export function createWithdrawalPriceOracle(publicClient: ViemPublicClient, gasSafetyMultiplier: number): PriceOracle {
  const gasBps = multiplierToBps(gasSafetyMultiplier);

  return {
    getGasCost: async (gas: bigint): Promise<bigint> => {
      const gasPrice = await publicClient.getGasPrice();
      return (gas * gasPrice * gasBps) / 10_000n;
    },
    getNativeTokenPrice: (value: bigint): Promise<bigint> => Promise.resolve(value),
    getTokenPrice: (_token: EthAddress, value: bigint): Promise<bigint> => Promise.resolve(value),
  };
}
