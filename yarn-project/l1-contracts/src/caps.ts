/**
 * The deposit rate limit of an `OxidePortal` (`Caps.sol`), read at one L1 block. All values are in raw token units:
 * `rate` is `RATE()` per second, `globalLimit` is `GLOBAL_LIMIT()` and `available` is `getCurrentAvailable()`.
 */
export interface CapsState {
  rate: bigint;
  globalLimit: bigint;
  available: bigint;
}

/**
 * The number of seconds after the block that `state` was read at until the portal accepts a deposit that marks
 * `amount`, if no other deposit uses the limit in that time. `amount` is the credited amount: the deposit minus the
 * FPC funding cut. Returns `0n` when `amount` fits now. Returns `undefined` when no wait is sufficient: `amount` is
 * more than `globalLimit`, or `rate` is zero. The per-transaction cap (`TX_AMOUNT_CAP`) is a different check, and
 * this function does not apply it.
 *
 * No imports, so a browser can use this module without the contract artifacts.
 *
 * @throws TypeError when a value is not a bigint.
 * @throws RangeError when a value is negative or `available` is more than `globalLimit`. `Caps` cannot have that state.
 */
export function secondsUntilAvailable(state: CapsState, amount: bigint): bigint | undefined {
  const { rate, globalLimit, available } = state;
  for (const [name, value] of [
    ['rate', rate],
    ['globalLimit', globalLimit],
    ['available', available],
    ['amount', amount],
  ] as const) {
    if (typeof value !== 'bigint') {
      throw new TypeError(`secondsUntilAvailable: ${name} is not a bigint`);
    }
    if (value < 0n) {
      throw new RangeError(`secondsUntilAvailable: ${name} ${value} is negative`);
    }
  }
  if (available > globalLimit) {
    throw new RangeError(`secondsUntilAvailable: available ${available} is more than globalLimit ${globalLimit}`);
  }
  if (amount <= available) {
    return 0n;
  }
  if (amount > globalLimit || rate === 0n) {
    return undefined;
  }
  return (amount - available + rate - 1n) / rate;
}
