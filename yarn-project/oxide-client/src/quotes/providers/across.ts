import type { NO_TOKEN, Step, acrossSteps } from '@oxide/l1-contracts/multi_step/index.js';

import type { Address } from 'viem';

import { nowSeconds } from '../api.js';
import {
  type BridgeProvider,
  type BridgeRequest,
  type BridgeUser,
  type Destination,
  type Quote,
  QuoteError,
} from '../types.js';
import { type AcrossApiOptions, fetchAcrossSuggestedFees } from './across_api.js';

export type AcrossProviderConfig = {
  steps: ReturnType<typeof acrossSteps>;
  api?: AcrossApiOptions;
};

export type AcrossRequest<In extends Address = Address> = BridgeRequest & {
  token: In;
};

export type AcrossQuote<In extends Address = Address> = Quote & {
  token: In;
  destination: Destination;
  outputDecimals: number;
  /** In the units of `token`. */
  fee: bigint;
  /** Seconds. */
  fillTime: number;
};

/** Bounded at `expectedOut`. See "Bounds" in `quotes/README.md`. */
export function across(c: AcrossProviderConfig) {
  const provider = {
    /** `undefined` when Across has the route disabled. */
    async quote<In extends Address>(r: AcrossRequest<In>): Promise<AcrossQuote<In> | undefined> {
      const fees = await fetchAcrossSuggestedFees(
        {
          inputToken: r.token,
          outputToken: r.destination.token,
          destinationChainId: r.destination.chainId,
          amount: r.amount,
        },
        c.api,
      );
      if (!fees) {
        return undefined;
      }
      if (r.amount < fees.minDeposit || r.amount > fees.maxDeposit) {
        throw new QuoteError('amount', `Across takes from ${fees.minDeposit} to ${fees.maxDeposit} of ${r.token}`, {
          min: fees.minDeposit,
          max: fees.maxDeposit,
        });
      }
      const percentageFee = fees.totalRelayFee - fees.relayerGasFee;
      const fee = percentageFee + ACROSS_GAS_FEE_MARGIN * fees.relayerGasFee;
      if (r.amount <= fee) {
        throw new QuoteError('amount', `The Across fee (${fee}) takes the whole deposit (${r.amount})`);
      }
      const expectedOut = scale(r.amount - fee, fees.inputDecimals, fees.outputDecimals);
      return {
        token: r.token,
        destination: r.destination,
        outputDecimals: fees.outputDecimals,
        fee,
        fillTime: fees.estimatedFillTimeSec,
        amount: r.amount,
        expectedOut,
        minOut: expectedOut,
        quotedAt: nowSeconds(),
      };
    },

    step<In extends Address>(q: AcrossQuote<In>, user: BridgeUser): Step<In, NO_TOKEN> {
      return c.steps.deposit({
        inputToken: q.token,
        destinationChainId: BigInt(q.destination.chainId),
        outputToken: q.destination.token,
        outputDecimals: q.outputDecimals,
        recipient: user.recipient,
        fee: q.fee,
        refundTo: user.refundTo,
        fillDeadlineOffset: ACROSS_FILL_DEADLINE_OFFSET,
      });
    },
  } satisfies BridgeProvider<AcrossRequest, AcrossQuote>;
  return provider;
}

/** As `AcrossAdapter` scales the output. */
function scale(amount: bigint, fromDecimals: number, toDecimals: number): bigint {
  return toDecimals >= fromDecimals
    ? amount * 10n ** BigInt(toDecimals - fromDecimals)
    : amount / 10n ** BigInt(fromDecimals - toDecimals);
}

/** Seconds after the deposit opens on L1 until an unfilled deposit refunds. */
const ACROSS_FILL_DEADLINE_OFFSET = 6 * 3600;

/** Covers a rise in destination gas before the finalization, and the percentage fee on any input above the quoted `amount`. */
const ACROSS_GAS_FEE_MARGIN = 2n;
