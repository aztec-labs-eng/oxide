import type { NO_TOKEN, Step } from '@oxide/l1-contracts/multi_step/index.js';

import type { Address } from 'viem';

/** As the APIs number it. */
export const ETHEREUM_CHAIN_ID = 1;

/** What a provider pays now, and the least its step lets through. */
export type Quote = {
  amount: bigint;
  expectedOut: bigint;
  minOut: bigint;
  /** Unix seconds. The UI decides when a quote is too old to show. */
  quotedAt: number;
};

/** `recipient` gets the output, and `refundTo` gets the input back on L1. */
export type BridgeUser = {
  recipient: Address;
  refundTo: Address;
};

export type Destination = {
  chainId: number;
  token: Address;
};

/** A middle hop passes `UNBOUNDED`. */
export type SwapStepOptions = {
  minOut?: bigint;
};

export type SwapProvider<R, Q extends Quote> = {
  /** `undefined` when the config cannot serve the request. Throws a `QuoteError` otherwise, `api` for a failed request. */
  quote(r: R): Promise<Q | undefined>;
  step(q: Q, o?: SwapStepOptions): Step;
};

export type BridgeRequest = {
  token: Address;
  destination: Destination;
  amount: bigint;
  /** Bridges that fix their fee ignore it, so one request serves every bridge. */
  maxSlippageBps: number;
};

export type BridgeProvider<R extends BridgeRequest, Q extends Quote> = {
  /** `undefined` when the config cannot serve the request. Throws a `QuoteError` otherwise, `api` for a failed request. */
  quote(r: R): Promise<Q | undefined>;
  step(q: Q, user: BridgeUser): Step<Address, NO_TOKEN>;
};

/** Why a quote failed: the API (retry), the `amount` (change it, within `bounds` when given), or the config (a bug). */
export class QuoteError extends Error {
  constructor(
    readonly reason: 'api' | 'amount' | 'config',
    message: string,
    readonly bounds?: { min: bigint; max: bigint },
  ) {
    super(message);
    this.name = 'QuoteError';
  }
}
