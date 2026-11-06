import { QuoteError } from './types.js';

/** `amount` less `maxSlippageBps`, rounded down. */
export function lessSlippage(amount: bigint, maxSlippageBps: number): bigint {
  assertSlippage(maxSlippageBps);
  return (amount * BigInt(BPS_DENOMINATOR - maxSlippageBps)) / BigInt(BPS_DENOMINATOR);
}

/** Throws when `maxSlippageBps` is not an integer from 0 to 9999. */
export function assertSlippage(maxSlippageBps: number): void {
  if (!Number.isInteger(maxSlippageBps) || maxSlippageBps < 0 || maxSlippageBps >= BPS_DENOMINATOR) {
    throw new QuoteError(
      'config',
      `maxSlippageBps (${maxSlippageBps}) must be an integer from 0 to ${BPS_DENOMINATOR - 1}`,
    );
  }
}

const BPS_DENOMINATOR = 10_000;
