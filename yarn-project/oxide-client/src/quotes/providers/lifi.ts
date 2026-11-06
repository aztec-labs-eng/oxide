import { ETH, type LifiOpen, type NO_TOKEN, type Step, type lifiSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type Hex, isAddressEqual, pad, zeroAddress } from 'viem';

import { nowSeconds } from '../api.js';
import { assertSlippage, lessSlippage } from '../slippage.js';
import {
  type BridgeProvider,
  type BridgeRequest,
  type BridgeUser,
  ETHEREUM_CHAIN_ID,
  type Quote,
  QuoteError,
} from '../types.js';
import { type LifiApiOptions, fetchLifiQuote } from './lifi_api.js';

export type LifiProviderConfig = {
  /** A quote names the adapter as the user and the receiver. The price does not depend on them. */
  steps: ReturnType<typeof lifiSteps>;
  /** The LI.FI escrow that the orders open on. A quote for another one is refused. */
  inputSettler: Address;
  /** The oracles that prove a fill on L1. A same-chain order and a cross-chain order use different ones. */
  inputOracles: { sameChain: Address; crossChain: Address };
  api?: LifiApiOptions;
};

/** A swap on Ethereum has `destination.chainId` 1. */
export type LifiRequest<In extends Address = Address> = BridgeRequest & {
  token: In;
};

export type LifiOrderQuote<In extends Address = Address> = Quote & {
  /** The quoted order, less the user fields and the bound. */
  order: Omit<LifiOpen<In>, 'recipient' | 'refundTo' | 'minOut'>;
  /** Unix seconds. After it any solver may fill the order, still bounded at `minOut`. */
  validUntil: number;
};

/** The order opens at the finalization with the quote's windows, so any solver can fill it, bounded at `minOut`. */
export function lifi(c: LifiProviderConfig) {
  const provider = {
    async quote<In extends Address>(r: LifiRequest<In>): Promise<LifiOrderQuote<In>> {
      assertSlippage(r.maxSlippageBps);
      const quote = await fetchLifiQuote(
        {
          user: c.steps.address,
          input: { chainId: ETHEREUM_CHAIN_ID, token: r.token, amount: r.amount },
          output: { chainId: r.destination.chainId, token: orderToken(r.destination.token), receiver: c.steps.address },
        },
        c.api,
      );
      if (!quote) {
        throw new QuoteError(
          'api',
          `No LI.FI solver quotes ${r.token} to ${r.destination.token} on chain ${r.destination.chainId} now`,
        );
      }
      if (!isAddressEqual(quote.inputSettler, c.inputSettler)) {
        throw new QuoteError(
          'config',
          `LI.FI quoted for the settler ${quote.inputSettler}, but the orders open on ${c.inputSettler}`,
        );
      }
      const { order } = quote;
      const inputOracle =
        r.destination.chainId === ETHEREUM_CHAIN_ID ? c.inputOracles.sameChain : c.inputOracles.crossChain;
      if (!isAddressEqual(order.inputOracle, inputOracle)) {
        throw new QuoteError(
          'config',
          `LI.FI quoted for the oracle ${order.inputOracle}, but this order proves on ${inputOracle}`,
        );
      }
      const [output, ...moreOutputs] = order.outputs;
      if (!output || moreOutputs.length > 0 || order.inputs.length !== 1) {
        throw new QuoteError('config', 'LI.FI quoted an order with more than one input or output');
      }
      if (output.chainId !== BigInt(r.destination.chainId) || !sameToken(output.token, r.destination.token)) {
        throw new QuoteError(
          'config',
          `LI.FI quoted an output of ${output.token} on chain ${output.chainId}, not the destination`,
        );
      }
      const now = nowSeconds();
      const fillWindow = order.fillDeadline - now;
      const expiryWindow = order.expires - now;
      if (fillWindow <= 0) {
        throw new QuoteError('api', `The fill deadline ${order.fillDeadline} of the LI.FI quote has passed`);
      }
      if (expiryWindow <= fillWindow) {
        throw new QuoteError(
          'config',
          `LI.FI quoted a fill deadline of ${order.fillDeadline} and an expiry of ${order.expires}`,
        );
      }
      return {
        order: {
          token: r.token,
          destinationChainId: BigInt(r.destination.chainId),
          inputSettler: c.inputSettler,
          inputOracle,
          outputOracle: output.oracle,
          outputSettler: output.settler,
          outputToken: r.destination.token,
          nonce: order.nonce,
          fillWindow,
          expiryWindow,
          context: output.context,
        },
        amount: r.amount,
        expectedOut: output.amount,
        minOut: lessSlippage(output.amount, r.maxSlippageBps),
        quotedAt: now,
        validUntil: quote.validUntil,
      };
    },

    step<In extends Address>(q: LifiOrderQuote<In>, user: BridgeUser): Step<In, NO_TOKEN> {
      return c.steps.open({ ...q.order, recipient: user.recipient, refundTo: user.refundTo, minOut: q.minOut });
    },
  } satisfies BridgeProvider<LifiRequest, LifiOrderQuote>;
  return provider;
}

/** The order and the quote request name the native token zero. LI.FI quotes nothing for `ETH`. */
function orderToken(token: Address) {
  return isAddressEqual(token, ETH) ? zeroAddress : token;
}

function sameToken(quoted: Hex, token: Address) {
  return quoted.toLowerCase() === pad(orderToken(token), { size: 32 }).toLowerCase();
}
