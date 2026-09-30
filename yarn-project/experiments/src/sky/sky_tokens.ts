// Mainnet addresses of the Sky savings route that `SkyWithdrawalExecutor` and `SkyEscrow` use.
// They mirror the constants in `l1-contracts/test/periphery/experiments/sky/SkySavings.fork.t.sol`, which
// verifies them against a mainnet fork. Keep the two sets in step.
import { EthAddress } from '@aztec/foundation/eth-address';

import { MAINNET_DAI } from '@oxide/l1-contracts/deposit_tokens.js';

/** The Sky stablecoin the converter mints from DAI. */
export const MAINNET_USDS = EthAddress.fromString('0xdC035D45d973E3EC169d2276DDab16f1e407384F');

/** The ERC-4626 savings vault the deposited USDS earns in. */
export const MAINNET_SUSDS = EthAddress.fromString('0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD');

/** The Sky converter that swaps DAI for USDS one for one, in both directions. */
export const MAINNET_DAI_USDS = EthAddress.fromString('0x3225737a9Bbb6473CB4a45b7244ACa2BeFdB276A');

/** The mainnet Sky route, in the shape the Sky deploy helpers take. */
export const MAINNET_SKY = {
  dai: MAINNET_DAI,
  usds: MAINNET_USDS,
  sUsds: MAINNET_SUSDS,
  daiUsds: MAINNET_DAI_USDS,
} as const;
