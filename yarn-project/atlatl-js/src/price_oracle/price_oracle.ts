import { EthAddress } from '@aztec/foundation/eth-address';

export interface PriceOracle {
  // Returns the native-token amount needed to pay for the given gas units.
  getGasCost(gas: bigint): Promise<bigint>;
  // Returns the current L1 basefee (wei per gas).
  getBaseFee(): Promise<bigint>;
  // Converts a native-token amount into the oracle's common quote currency.
  getNativeTokenPrice(value: bigint): Promise<bigint>;
  // Converts a token amount into the oracle's common quote currency.
  getTokenPrice(token: EthAddress, value: bigint): Promise<bigint>;
  // Inverse quote: the token amount worth the given native-token value; `roundUp` picks ceiling over floor
  // division. Throws for a token the oracle cannot price (costs cannot be expressed in it).
  getTokenAmountForNative(token: EthAddress, nativeValue: bigint, roundUp: boolean): Promise<bigint>;
}
