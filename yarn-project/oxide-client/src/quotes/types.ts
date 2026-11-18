import type { NO_TOKEN, Step } from '@oxide/l1-contracts/multi_step/index.js';

import type { Address } from 'viem';

export const ETHEREUM_CHAIN_ID = 1;

export type Quote = {
  expectedOut: bigint;
};

export type SwapStepOptions = { minOut: bigint } | { maxSlippageBps: number };

export type SwapProvider<TRequest, TQuote extends Quote> = {
  /** `undefined` when the provider does not serve the pair. Throws when it cannot quote. */
  quote(request: TRequest): Promise<TQuote | undefined>;
  step(quote: TQuote, options: SwapStepOptions): Step;
};

export type EvmDestination = { kind: 'evm'; chainId: number; token: Address };

/** `token` is the base58 key of the mint. */
export type SolanaDestination = { kind: 'solana'; token: string };

export type BridgeDestination = EvmDestination | SolanaDestination;

export type BridgeRequest<Destination extends BridgeDestination = BridgeDestination> = {
  token: Address;
  destination: Destination;
  amount: bigint;
};

export type BridgeProvider<TRequest extends BridgeRequest, TQuote extends Quote, TOptions> = {
  /** `undefined` when the provider does not serve the pair. Throws when it cannot quote. */
  quote(request: TRequest): Promise<TQuote | undefined>;
  step(quote: TQuote, options: TOptions): Step<Address, NO_TOKEN>;
};
