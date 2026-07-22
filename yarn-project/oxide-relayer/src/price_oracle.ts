import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';

function multiplierToBps(multiplier: number): bigint {
  return BigInt(Math.round(multiplier * 10_000));
}

/** Fail closed when profit-gated submission is enabled but only the identity placeholder oracle is available (GK-821). */
export function assertProfitGateSupported(submissionEnabled: boolean, allowUnprofitable: boolean, label: string): void {
  if (submissionEnabled && !allowUnprofitable) {
    throw new Error(
      `${label} submission needs a price oracle that quotes gas in token terms, but only the identity placeholder ` +
        `is configured. Set OXIDE_RELAYER_ALLOW_UNPROFITABLE=true or wire a real price feed.`,
    );
  }
}

/**
 * V1 price oracle shared by deposit, withdrawal, and L1-operation profitability.
 *
 * TODO(GK-894): wire a real token/ETH price feed and relayer min-profit policy. L1-operation payout tokens are
 * broadcaster-chosen, so this might need to only whitelist some tokens.
 *
 * Until then this is an identity placeholder, so the profit-gated path is refused at startup by
 * {@link assertProfitGateSupported}.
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
    getTokenAmountForNative: (_token: EthAddress, nativeValue: bigint, _roundUp: boolean): Promise<bigint> =>
      Promise.resolve(nativeValue),
  };
}
