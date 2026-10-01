/**
 * Gas to add to an executor gas estimate before it becomes the gas limit of the sent transaction. The estimate runs
 * against `minPayout = 0` calldata (32 zero bytes at 4 gas each) while the sent transaction has a non-zero
 * `minPayout` (up to 32 non-zero bytes at 16 gas each), so intrinsic calldata gas grows by at most 32 * 12 = 384.
 */
export const EXECUTOR_MIN_PAYOUT_CALLDATA_GAS = 384n;
