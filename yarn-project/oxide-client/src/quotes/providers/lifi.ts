import { ETH, type LifiOpen, type NO_TOKEN, type Step, type lifiSteps } from '@oxide/l1-contracts/multi_step/index.js';

import { type Address, type Hex, isAddressEqual, pad, zeroAddress } from 'viem';

import {
  type BridgeProvider,
  type BridgeRequest,
  ETHEREUM_CHAIN_ID,
  type Quote,
  type SwapStepOptions,
} from '../types.js';
import { destinationBytes32, stepMinOut } from '../utils.js';
import { type LifiApiOptions, fetchLifiQuote } from './lifi_api.js';

export type LifiProviderConfig = {
  /** The quote names the adapter as user. */
  steps: ReturnType<typeof lifiSteps>;
  /** A quote for another settler is refused. */
  inputSettler: Address;
  /** Same-chain and cross-chain orders prove fills on different oracles. */
  inputOracles: { sameChain: Address; crossChain: Address };
  api?: LifiApiOptions;
};

export type LifiRequest<In extends Address = Address> = BridgeRequest & {
  token: In;
  /** In the address format of the destination. LI.FI quotes for it, and on Solana only for a wallet. */
  recipient: string;
};

export type LifiOrderQuote<In extends Address = Address> = Quote & {
  order: Omit<LifiOpen<In>, 'refundTo' | 'minOut'>;
  /** Unix seconds. */
  validUntil: number;
};

export type LifiStepOptions = SwapStepOptions & {
  /** Gets the input back on L1 when no solver fills. */
  refundTo: Address;
};

export function lifi(config: LifiProviderConfig) {
  return {
    async quote<In extends Address>(request: LifiRequest<In>): Promise<LifiOrderQuote<In>> {
      const { destination } = request;
      const destinationChainId = destination.kind === 'evm' ? destination.chainId : LIFI_SOLANA_CHAIN_ID;
      const recipient = destinationBytes32(destination, request.recipient);
      const quote = await fetchLifiQuote(
        {
          user: config.steps.address,
          input: { chainId: ETHEREUM_CHAIN_ID, token: request.token, amount: request.amount },
          output: {
            kind: destination.kind,
            chainId: destinationChainId,
            token: destination.kind === 'evm' ? orderToken(destination.token) : destination.token,
            receiver: request.recipient,
          },
        },
        config.api,
      );
      if (!quote) {
        const where = destination.kind === 'evm' ? `chain ${destination.chainId}` : 'Solana';
        throw new Error(`No LI.FI solver quotes ${request.token} to ${destination.token} on ${where} now`);
      }
      if (!isAddressEqual(quote.inputSettler, config.inputSettler)) {
        throw new Error(
          `LI.FI quoted for the settler ${quote.inputSettler}, but the orders open on ${config.inputSettler}`,
        );
      }
      const { order } = quote;
      const inputOracle =
        destinationChainId === ETHEREUM_CHAIN_ID ? config.inputOracles.sameChain : config.inputOracles.crossChain;
      if (!isAddressEqual(order.inputOracle, inputOracle)) {
        throw new Error(`LI.FI quoted for the oracle ${order.inputOracle}, but this order proves on ${inputOracle}`);
      }
      const [output, ...moreOutputs] = order.outputs;
      if (!output || moreOutputs.length > 0 || order.inputs.length !== 1) {
        throw new Error('LI.FI quoted an order with more than one input or output');
      }
      // An EVM token stays an address, so the order can still map `ETH` to zero.
      const outputToken =
        destination.kind === 'evm' ? destination.token : destinationBytes32(destination, destination.token);
      if (output.chainId !== BigInt(destinationChainId) || !sameToken(output.token, outputToken)) {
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
          destinationChainId: BigInt(destinationChainId),
          inputSettler: config.inputSettler,
          inputOracle,
          outputOracle: output.oracle,
          outputSettler: output.settler,
          outputToken,
          recipient,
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
        refundTo: options.refundTo,
        minOut: stepMinOut(quote, options),
      });
    },
  } satisfies BridgeProvider<LifiRequest, LifiOrderQuote, LifiStepOptions>;
}

/** LI.FI names the native token of an EVM chain zero. */
function orderToken(token: Hex) {
  return token.toLowerCase() === ETH.toLowerCase() ? zeroAddress : token;
}

function sameToken(quoted: Hex, token: Hex) {
  return quoted.toLowerCase() === pad(orderToken(token), { size: 32 }).toLowerCase();
}

/** LI.FI's id for Solana, in its API and in its orders. */
const LIFI_SOLANA_CHAIN_ID = 1_151_111_081_099_710;
