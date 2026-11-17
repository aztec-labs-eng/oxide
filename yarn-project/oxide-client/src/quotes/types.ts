import type { NO_TOKEN, Step } from '@oxide/l1-contracts/multi_step/index.js';

import type { Address } from 'viem';

export const ETHEREUM_CHAIN_ID = 1;

export type Quote = {
  expectedOut: bigint;
};

export type BridgeStepOptions = {
  recipient: Address;
  /** Gets the input back on L1 when the bridge does not deliver. */
  refundTo: Address;
};

export type SwapStepOptions = { minOut: bigint } | { maxSlippageBps: number };

export type SwapProvider<TRequest, TQuote extends Quote> = {
  /** `undefined` when the provider does not serve the pair. Throws when it cannot quote. */
  quote(request: TRequest): Promise<TQuote | undefined>;
  step(quote: TQuote, options: SwapStepOptions): Step;
};

export type BridgeRequest = {
  token: Address;
  destination: { chainId: number; token: Address };
  amount: bigint;
};

export type BridgeProvider<TRequest extends BridgeRequest, TQuote extends Quote, TOptions = BridgeStepOptions> = {
  /** `undefined` when the provider does not serve the pair. Throws when it cannot quote. */
  quote(request: TRequest): Promise<TQuote | undefined>;
  step(quote: TQuote, options: TOptions): Step<Address, NO_TOKEN>;
};
