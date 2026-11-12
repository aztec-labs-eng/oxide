import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MultiStepExecutorAbi } from '@oxide/l1-contracts/abis/MultiStepExecutor.js';

import { type Address, type FeeValuesEIP1559, type Hex, type PublicClient, bytesToHex, erc20Abi, size } from 'viem';

import { ETH_USD_FEED_DECIMALS, readUsdPerEth } from './eth_usd_price_feed.js';
import {
  type L1OperationQuoteBlock,
  SIMULATED_SENDER_BALANCE,
  UINT256_EXTRA_CALLDATA_GAS,
  baseFeeOf,
  estimateL1OperationFeeValues,
  gasCostAtQuotePrice,
  l1OperationGasLimit,
  simulationGasLimit,
  tokenUnitsPerEth,
} from './l1_operation_quote.js';
import { PAR_TOKEN_PRICE, type PortalTokenPrice } from './partial_epoch_proof_profit.js';

/**
 * The relayer tip of a withdraw-and-execute route that gets no subsidy. The wallet fixes the tip in the L2 withdrawal,
 * and the relayer sends the withdrawal after the proof, at a later gas price. The relayer sends it only when the tip
 * covers `gasToCover` at the base fee plus the priority fee of that time. So the tip is:
 *
 *   gas bound × (base fee + priority fee) × headroom
 *
 * The gas bound is the most `gasToCover` that the wallet expects from the relayer. The price is the price that the
 * relayer quotes at, from the same functions. The headroom pays for a gas price that rises until the proof. A tip that
 * is too low does not lose funds: the relayer defers the withdrawal until the gas price falls.
 *
 * Every live portal has an `OperationExecutor` that prices `gasToCover` at the gas price of the transaction. This
 * module does not quote for an older executor, which requires the gas at the fee ceiling.
 */

/** How much more than the gas cost at the quote block the tip pays, in percent. */
export const RELAYER_TIP_HEADROOM_PERCENT = 50n;

/**
 * The most gas that the relayer covers for a multi-step withdrawal, less the gas of its route: the gas of the relayer
 * transaction outside `MultiStepExecutor.execute`. It applies to DAI and to sUSDS, to an Outbox path of 20 or less,
 * and to a user payload of {@link MAX_QUOTED_USER_PAYLOAD_BYTES} or less. It is the gas of the state that uses the
 * most on a portal that is not frozen: a relayer that holds none of the token and an `OperationExecutor` that holds
 * some of it. `MultiStepWithdrawalGasBound.fork.t.sol` measures it, and has the same value.
 *
 * A frozen portal accepts only a withdrawal from before the freeze, so a freeze comes after the quote. Its checks use
 * about 6,500 gas more, which the headroom pays for.
 */
export const PORTAL_WITHDRAWAL_GAS_BOUND = 182_000n;

/**
 * The longest user payload that {@link PORTAL_WITHDRAWAL_GAS_BOUND} applies to. The gas outside the route rises with
 * the length of the payload, because the `OperationExecutor` and the portal each copy it.
 */
export const MAX_QUOTED_USER_PAYLOAD_BYTES = 4096;

/** `IExecutor.Flow.Withdrawal`. */
const WITHDRAWAL_FLOW = 0;

/** The tip of the first simulation. The gas of the tip transfer does not change with a nonzero amount. */
const PLACEHOLDER_TIP = 1n;

/** The gas limit of the simulated transfer that funds the executor. An ERC-20 transfer uses much less. */
const FUNDING_TRANSFER_GAS = 500_000n;

/** How many payloads {@link quoteMultiStepWithdrawalTip} simulates after the first one. */
const MAX_QUOTE_ROUNDS = 3;

/**
 * The simulated gas bound does not apply to the route. Quote the route with {@link quoteRelayerTip} and a gas bound
 * that a test pins.
 */
export class RouteNeedsPinnedGasBoundError extends Error {
  constructor(reason: string, options?: ErrorOptions) {
    super(`${reason}: quote this route with a pinned gas bound`, options);
    this.name = 'RouteNeedsPinnedGasBoundError';
  }
}

/** The route failed in a simulation: `MultiStepExecutor.execute` reverted or ran out of gas. */
class RouteFailedError extends Error {}

/** The fees and the prices of one quote. */
interface RelayerTipPrices {
  quoteBlock: L1OperationQuoteBlock;
  feeValues: FeeValuesEIP1559;
  /** The ETH/USD feed answer, with 8 decimals. */
  usdPerEth: bigint;
  /** The units of the payout token that one ETH is worth, as the relayer rounds them. */
  tokenWeiPerEth: bigint;
}

export interface RelayerTipQuote {
  /** The tip to put in the withdrawal, in units of the payout token. */
  relayerTip: bigint;
  /** The gas cost that the relayer requires for `gasBound` at the fees and the prices of this quote. */
  minPayout: bigint;
  gasBound: bigint;
  baseFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  /** The ETH/USD feed answer, with 8 decimals. */
  usdPerEth: bigint;
}

export interface RelayerTipPriceArgs {
  ethUsdFeed: Address;
  /** The price of the payout token. Default to one USD for a token of 18 decimals. Give the vault rate for sUSDS. */
  payoutTokenPrice?: PortalTokenPrice;
  /** Default to {@link RELAYER_TIP_HEADROOM_PERCENT}. */
  headroomPercent?: bigint;
}

type PriceClient = Pick<PublicClient, 'getBlock' | 'estimateMaxPriorityFeePerGas' | 'readContract'>;
type SimulationClient = Pick<PublicClient, 'simulateBlocks'>;

/**
 * The tip for `gasBound`: its gas cost at the base fee of the quote block plus the priority fee, with the headroom.
 * Rounds up.
 */
export function quotedRelayerTip(
  gasBound: bigint,
  quoteBlock: L1OperationQuoteBlock,
  feeValues: FeeValuesEIP1559,
  tokenWeiPerEth: bigint,
  headroomPercent: bigint = RELAYER_TIP_HEADROOM_PERCENT,
): bigint {
  const gasCost = gasCostAtQuotePrice(gasBound, quoteBlock, feeValues, tokenWeiPerEth);
  return (gasCost * (100n + headroomPercent) + 99n) / 100n;
}

/**
 * Quotes the tip for a route with a known gas bound, at the latest block. Use it for a route whose gas a test pins.
 * For a multi-step route, {@link quoteMultiStepWithdrawalTip} finds the gas bound.
 */
export async function quoteRelayerTip(
  client: PriceClient,
  args: RelayerTipPriceArgs & { gasBound: bigint },
): Promise<RelayerTipQuote> {
  return quoteAt(await readRelayerTipPrices(client, args), args.gasBound, args.headroomPercent);
}

export interface MultiStepRouteSimulation {
  portal: Address;
  /** The `MultiStepExecutor` of the deployment. */
  executor: Address;
  /** The token of the portal. */
  token: Address;
  /** The amount that the portal gives to the executor: the withdrawal amount less the prover tip. */
  executionAmount: bigint;
  userPayload: Hex;
  /** The address that gets the relayer tip: the `OperationExecutor` of the deployment. */
  tipRecipient: Address;
  feeValues: FeeValuesEIP1559;
  quoteBlock: L1OperationQuoteBlock;
}

/**
 * The gas that the route of a multi-step withdrawal uses, as a transaction of its own from the portal. The simulation
 * does what the portal does in `withdraw`: it sends `executionAmount` to the executor, then it calls `execute`. The
 * portal holds the funds of the withdrawal, so the simulation needs no token balance override. It runs on top of the
 * quote block, as the simulations of the relayer do.
 *
 * Then the route must pass at 3/2 of that gas: the rule of the first gas limit of the relayer
 * ({@link l1OperationGasLimit}). A route that requires much more gas than it uses does not pass, for example a user
 * operation through the EntryPoint. For such a route the relayer raises the gas limit, and `gasToCover` is then 2/3 of
 * the gas limit, more than the gas used.
 *
 * Limits of the result:
 * - It is the gas of the route only if its steps use the same gas in the withdrawal. A step that reads `tx.origin`,
 *   the gas left, or the state of the withdrawal can use a different amount.
 * - A route that requires almost 3/2 of the gas that it uses can pass here and still make the relayer raise the gas
 *   limit.
 * In these cases the tip can be too low, and the relayer defers the withdrawal.
 */
export async function simulateMultiStepRouteGas(
  client: SimulationClient,
  route: MultiStepRouteSimulation,
): Promise<bigint> {
  const routeGas = await simulateRoute(client, route);
  const gas = l1OperationGasLimit(routeGas, route.quoteBlock);
  try {
    await simulateRoute(client, route, gas);
  } catch (cause) {
    // An error of the node says nothing about the gas that the route requires.
    if (!(cause instanceof RouteFailedError)) {
      throw cause;
    }
    throw new RouteNeedsPinnedGasBoundError(`the route uses ${routeGas} gas and does not pass with ${gas} gas`, {
      cause,
    });
  }
  return routeGas;
}

/**
 * The gas bound of a multi-step withdrawal whose route uses `routeGas` in {@link simulateMultiStepRouteGas}, with the
 * limits of that function.
 */
export function multiStepWithdrawalGasBound(routeGas: bigint, userPayload: Hex): bigint {
  requireQuotedPayloadLength(userPayload);
  return routeGas + PORTAL_WITHDRAWAL_GAS_BOUND;
}

/** Throws for a user payload that is longer than {@link PORTAL_WITHDRAWAL_GAS_BOUND} applies to. */
function requireQuotedPayloadLength(userPayload: Hex): void {
  const payloadBytes = size(userPayload);
  if (payloadBytes > MAX_QUOTED_USER_PAYLOAD_BYTES) {
    throw new RouteNeedsPinnedGasBoundError(
      `the user payload has ${payloadBytes} bytes, more than ${MAX_QUOTED_USER_PAYLOAD_BYTES}`,
    );
  }
}

export type MultiStepWithdrawalTipQuoteArgs = Omit<
  MultiStepRouteSimulation,
  'userPayload' | 'feeValues' | 'quoteBlock'
> &
  RelayerTipPriceArgs & {
    /**
     * The user payload of the withdrawal for a relayer tip, as hex or as bytes. Two payloads can differ only in the tip
     * and in the amounts that follow from it, so use one recovery salt for all of them.
     */
    buildUserPayload: (relayerTip: bigint) => Hex | Uint8Array;
  };

export interface MultiStepWithdrawalTipQuote extends RelayerTipQuote {
  /** The payload for `relayerTip`. The simulation ran this payload. */
  userPayload: Hex;
  /** The gas that the route of `userPayload` uses. */
  routeGas: bigint;
}

/**
 * Quotes the tip of a multi-step withdrawal, at the latest block. The tip changes the payload and the amounts of the
 * route, and thus its gas. So the quote simulates the payload of a placeholder tip, quotes a tip, and simulates the
 * payload of that tip. It returns when the tip covers the quote for the gas of its own payload. If the gas rose, it
 * quotes again from the last simulation.
 *
 * The returned payload passed the simulation with the amounts that the tip leaves, for example the minimum output of
 * a swap.
 *
 * @example
 * const recoverySalt = Fr.random();
 * const withdrawalFor = (relayerTip: bigint) => buildMultiStepWithdrawal({ ...withdrawal, relayerTip, recoverySalt });
 * const quote = await quoteMultiStepWithdrawalTip(client, {
 *   ...deployment,
 *   executionAmount: withdrawal.amount - withdrawal.proverTip,
 *   buildUserPayload: relayerTip => withdrawalFor(relayerTip).operation.userPayload,
 * });
 * const { operation } = withdrawalFor(quote.relayerTip);
 */
export async function quoteMultiStepWithdrawalTip(
  client: PriceClient & SimulationClient,
  args: MultiStepWithdrawalTipQuoteArgs,
): Promise<MultiStepWithdrawalTipQuote> {
  const { headroomPercent } = args;
  const buildUserPayload = (relayerTip: bigint): Hex => {
    const built = args.buildUserPayload(relayerTip);
    const userPayload = typeof built === 'string' ? built : bytesToHex(built);
    // Before the simulation: a node can refuse a request with a payload of this length.
    requireQuotedPayloadLength(userPayload);
    return userPayload;
  };
  const prices = await readRelayerTipPrices(client, args);
  const route = (userPayload: Hex): MultiStepRouteSimulation => ({
    portal: args.portal,
    executor: args.executor,
    token: args.token,
    executionAmount: args.executionAmount,
    userPayload,
    tipRecipient: args.tipRecipient,
    feeValues: prices.feeValues,
    quoteBlock: prices.quoteBlock,
  });
  // The tip word of the next payload can have more nonzero bytes than the tip word of this one.
  const nextTip = (gasBound: bigint) =>
    quoteAt(prices, gasBound + UINT256_EXTRA_CALLDATA_GAS, headroomPercent).relayerTip;

  const placeholder = buildUserPayload(PLACEHOLDER_TIP);
  let relayerTip = nextTip(multiStepWithdrawalGasBound(await simulateRoute(client, route(placeholder)), placeholder));
  for (let round = 0; round < MAX_QUOTE_ROUNDS; round++) {
    const userPayload = buildUserPayload(relayerTip);
    const routeGas = await simulateMultiStepRouteGas(client, route(userPayload));
    const gasBound = multiStepWithdrawalGasBound(routeGas, userPayload);
    const quote = quoteAt(prices, gasBound, headroomPercent);
    if (quote.relayerTip <= relayerTip) {
      return { ...quote, relayerTip, userPayload, routeGas };
    }
    relayerTip = nextTip(gasBound);
  }
  throw new RouteNeedsPinnedGasBoundError(
    `the gas of the route rose with each of ${MAX_QUOTE_ROUNDS} tips, so no tip covers its own payload`,
  );
}

/** Reads the fees and the prices that one quote uses, at the latest block. */
async function readRelayerTipPrices(
  client: PriceClient,
  { ethUsdFeed, payoutTokenPrice = PAR_TOKEN_PRICE }: RelayerTipPriceArgs,
): Promise<RelayerTipPrices> {
  const quoteBlock = await client.getBlock({ blockTag: 'latest' });
  const [feeValues, usdPerEth] = await Promise.all([
    estimateL1OperationFeeValues(client, quoteBlock),
    readUsdPerEth(client, EthAddress.fromString(ethUsdFeed)),
  ]);
  const ethPrice = usdPerEth * 10n ** (18n - ETH_USD_FEED_DECIMALS);
  return { quoteBlock, feeValues, usdPerEth, tokenWeiPerEth: tokenUnitsPerEth(ethPrice, payoutTokenPrice) };
}

function quoteAt(prices: RelayerTipPrices, gasBound: bigint, headroomPercent?: bigint): RelayerTipQuote {
  const { quoteBlock, feeValues, usdPerEth, tokenWeiPerEth } = prices;
  return {
    relayerTip: quotedRelayerTip(gasBound, quoteBlock, feeValues, tokenWeiPerEth, headroomPercent),
    minPayout: gasCostAtQuotePrice(gasBound, quoteBlock, feeValues, tokenWeiPerEth),
    gasBound,
    baseFeePerGas: baseFeeOf(quoteBlock),
    ...feeValues,
    usdPerEth,
  };
}

/**
 * Simulates the transfer to the executor and the route, each as a transaction from the portal. Returns the gas that
 * the route uses after refunds. Throws if the transfer or the route fails. `gas` is the gas limit of the route.
 */
async function simulateRoute(client: SimulationClient, route: MultiStepRouteSimulation, gas?: bigint): Promise<bigint> {
  const { portal, executor, token, executionAmount, userPayload, tipRecipient, feeValues, quoteBlock } = route;
  const [block] = await client.simulateBlocks({
    blockNumber: quoteBlock.number,
    blocks: [
      {
        blockOverrides: { baseFeePerGas: baseFeeOf(quoteBlock) },
        stateOverrides: [{ address: portal, balance: SIMULATED_SENDER_BALANCE }],
        calls: [
          {
            to: token,
            abi: erc20Abi,
            functionName: 'transfer',
            args: [executor, executionAmount],
            from: portal,
            gas: FUNDING_TRANSFER_GAS,
            ...feeValues,
          },
          {
            to: executor,
            abi: MultiStepExecutorAbi,
            functionName: 'execute',
            args: [WITHDRAWAL_FLOW, executionAmount, userPayload, tipRecipient],
            from: portal,
            gas: gas ?? simulationGasLimit(quoteBlock) - FUNDING_TRANSFER_GAS,
            ...feeValues,
          },
        ],
      },
    ],
    // The same block conditions as the simulations of the relayer, which need validation for the base fee.
    validation: true,
  });
  const [transfer, execute] = block.calls;
  if (transfer.status === 'failure' || transfer.result === false) {
    const reason = transfer.status === 'failure' ? transfer.error.message : 'transfer returned false';
    throw new Error(`the portal cannot send ${executionAmount} of ${token} to the executor: ${reason}`);
  }
  if (execute.status === 'failure') {
    throw new RouteFailedError(`multi-step route simulation failed: ${execute.error.message}`);
  }
  return execute.gasUsed;
}
