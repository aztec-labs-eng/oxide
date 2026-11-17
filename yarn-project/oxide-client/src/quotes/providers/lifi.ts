import { ETH, type LifiOpen, type NO_TOKEN, type Step, type lifiSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type Hex, isAddressEqual, pad, zeroAddress } from 'viem';

import {
  type BridgeProvider,
  type BridgeRequest,
  type BridgeStepOptions,
  ETHEREUM_CHAIN_ID,
  type Quote,
  type SwapStepOptions,
} from '../types.js';
import { stepMinOut } from '../utils.js';
import { type LifiApiOptions, fetchLifiQuote } from './lifi_api.js';

export type LifiProviderConfig = {
  /** The quote names the adapter as user and receiver. */
  steps: ReturnType<typeof lifiSteps>;
  /** A quote for another settler is refused. */
  inputSettler: Address;
  /** Same-chain and cross-chain orders prove fills on different oracles. */
  inputOracles: { sameChain: Address; crossChain: Address };
  api?: LifiApiOptions;
};

export type LifiRequest<In extends Address = Address> = BridgeRequest & {
  token: In;
};

export type LifiOrderQuote<In extends Address = Address> = Quote & {
  order: Omit<LifiOpen<In>, 'recipient' | 'refundTo' | 'minOut'>;
  /** Unix seconds. */
  validUntil: number;
};

export type LifiStepOptions = BridgeStepOptions & SwapStepOptions;

export function lifi(config: LifiProviderConfig) {
  return {
    async quote<In extends Address>(request: LifiRequest<In>): Promise<LifiOrderQuote<In>> {
      const quote = await fetchLifiQuote(
        {
          user: config.steps.address,
          input: { chainId: ETHEREUM_CHAIN_ID, token: request.token, amount: request.amount },
          output: {
            chainId: request.destination.chainId,
            token: orderToken(request.destination.token),
            receiver: config.steps.address,
          },
        },
        config.api,
      );
      if (!quote) {
        throw new Error(
          `No LI.FI solver quotes ${request.token} to ${request.destination.token} on chain ${request.destination.chainId} now`,
        );
      }
      if (!isAddressEqual(quote.inputSettler, config.inputSettler)) {
        throw new Error(
          `LI.FI quoted for the settler ${quote.inputSettler}, but the orders open on ${config.inputSettler}`,
        );
      }
      const { order } = quote;
      const inputOracle =
        request.destination.chainId === ETHEREUM_CHAIN_ID
          ? config.inputOracles.sameChain
          : config.inputOracles.crossChain;
      if (!isAddressEqual(order.inputOracle, inputOracle)) {
        throw new Error(`LI.FI quoted for the oracle ${order.inputOracle}, but this order proves on ${inputOracle}`);
      }
      const [output, ...moreOutputs] = order.outputs;
      if (!output || moreOutputs.length > 0 || order.inputs.length !== 1) {
        throw new Error('LI.FI quoted an order with more than one input or output');
      }
      if (
        output.chainId !== BigInt(request.destination.chainId) ||
        !sameToken(output.token, request.destination.token)
      ) {
        throw new Error(`LI.FI quoted an output of ${output.token} on chain ${output.chainId}, not the destination`);
      }
      const now = Math.floor(Date.now() / 1000);
      const fillWindow = order.fillDeadline - now;
      const expiryWindow = order.expires - now;
      if (fillWindow <= 0) {
        throw new Error(`The fill deadline ${order.fillDeadline} of the LI.FI quote has passed`);
      }
      if (expiryWindow <= fillWindow) {
        throw new Error(`LI.FI quoted a fill deadline of ${order.fillDeadline} and an expiry of ${order.expires}`);
      }
      return {
        order: {
          token: request.token,
          destinationChainId: BigInt(request.destination.chainId),
          inputSettler: config.inputSettler,
          inputOracle,
          outputOracle: output.oracle,
          outputSettler: output.settler,
          outputToken: request.destination.token,
          nonce: order.nonce,
          fillWindow,
          expiryWindow,
          context: output.context,
        },
        expectedOut: output.amount,
        validUntil: quote.validUntil,
      };
    },

    step<In extends Address>(quote: LifiOrderQuote<In>, options: LifiStepOptions): Step<In, NO_TOKEN> {
      return config.steps.open({
        ...quote.order,
        recipient: options.recipient,
        refundTo: options.refundTo,
        minOut: stepMinOut(quote, options),
      });
    },
  } satisfies BridgeProvider<LifiRequest, LifiOrderQuote, LifiStepOptions>;
}

/** LI.FI names the native token zero. */
function orderToken(token: Address) {
  return isAddressEqual(token, ETH) ? zeroAddress : token;
}

function sameToken(quoted: Hex, token: Address) {
  return quoted.toLowerCase() === pad(orderToken(token), { size: 32 }).toLowerCase();
}
