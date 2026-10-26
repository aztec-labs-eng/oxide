import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { MAINNET_DAI, MAINNET_USDC } from '@oxide/l1-contracts/deposit_tokens.js';
import {
  ALL_BALANCE,
  CurveAdapterAbi,
  MakerPsmAdapterAbi,
  type MultiStepStep,
  type MultiStepTransfer,
  UniswapV3AdapterAbi,
  WethAdapterAbi,
  adapterStep,
  uniswapV3Path,
} from '@oxide/l1-contracts/multi_step_executor.js';
import { MAX_DAI_FOR_GAS, SwapRoute } from '@oxide/l1-contracts/swap_on_withdraw.js';
import { withdrawalNetAmount } from '@oxide/oxide-lib/executor.js';

import type { Address } from 'viem';

import {
  type MultiStepWithdrawal,
  type MultiStepWithdrawalArgs,
  buildMultiStepWithdrawal,
} from './multi_step_executor.js';

/** The markets that the swap routes trade on. */
export interface SwapMarkets {
  dai: EthAddress;
  usdc: EthAddress;
  weth: EthAddress;
  /** The Curve 3pool, with DAI, USDC and USDT at indexes 0, 1 and 2. The USDT route swaps on it. */
  threePool: EthAddress;
  /** A Maker PSM that sells USDC for DAI. The USDC and ETH routes swap on it. */
  makerPsm: EthAddress;
}

/** The mainnet {@link SwapMarkets}. */
export const MAINNET_SWAP_MARKETS: SwapMarkets = {
  dai: MAINNET_DAI,
  usdc: MAINNET_USDC,
  weth: EthAddress.fromString('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'),
  threePool: EthAddress.fromString('0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7'),
  makerPsm: EthAddress.fromString('0xf6e72Db5454dd049d0788e411b06CfAF16853042'),
};

/** The `MultiStepExecutor` adapters of a deployment. */
export interface SwapAdapters {
  curve: EthAddress;
  makerPsm: EthAddress;
  uniswapV3: EthAddress;
  weth: EthAddress;
}

/** The Uniswap V3 fee tier of the DAI/WETH and USDC/WETH pools that the routes use. */
const UNISWAP_V3_FEE = 500;
const THREE_POOL_DAI_INDEX = 0n;
const THREE_POOL_USDT_INDEX = 2n;

export interface SwapWithdrawalArgs extends Omit<MultiStepWithdrawalArgs, 'transfers' | 'steps'> {
  markets: SwapMarkets;
  adapters: SwapAdapters;
  route: SwapRoute;
  /** Final L1 recipient of the swap output. It must accept ETH on the ETH route, and when `daiForGas` is above 0. */
  l1Recipient: EthAddress;
  /**
   * The least that the route must pay `l1Recipient`, in the smallest unit of the output token, else the finalization
   * reverts. Required on every route but DAI, which takes no swap. {@link swapRouteAmountIn} gives the DAI the route
   * swaps.
   */
  minOut?: bigint;
  /** DAI that the withdrawal swaps to ETH for `l1Recipient` before the route. At most `MAX_DAI_FOR_GAS`. Defaults to 0. */
  daiForGas?: bigint;
  /**
   * The least ETH that the `daiForGas` swap must pay, else the finalization reverts. It must be 0 when `daiForGas` is
   * 0. Defaults to 0.
   */
  minEthForGas?: bigint;
}

/**
 * A swap withdrawal through the `MultiStepExecutor`. In the transaction that finalizes the withdrawal, the executor pays
 * its fee and `relayerTip`, swaps `daiForGas` to ETH, and swaps the rest along `route` for `l1Recipient`. Throws on a
 * value that makes the executor revert.
 */
export function buildSwapWithdrawal(args: SwapWithdrawalArgs): MultiStepWithdrawal {
  const { daiForGas = 0n, minEthForGas = 0n } = args;
  assertSwapWithdrawal({ ...args, daiForGas, minEthForGas });
  const recipient = args.l1Recipient.toString();
  const transfers: MultiStepTransfer[] = [];
  const steps: MultiStepStep[] = [];
  if (daiForGas > 0n) {
    transfers.push({ amount: daiForGas, recipient: args.adapters.uniswapV3.toString() });
    steps.push(...daiToEthSteps(args, minEthForGas, recipient));
  }
  const route = routeSteps(args, args.minOut ?? 0n, recipient);
  transfers.push({ amount: ALL_BALANCE, recipient: route.firstHop });
  steps.push(...route.steps);
  return buildMultiStepWithdrawal({ ...args, transfers, steps });
}

/** The DAI that the route of a swap withdrawal swaps: what the executor keeps after the fee, the tip and `daiForGas`. */
export function swapRouteAmountIn(
  args: Pick<SwapWithdrawalArgs, 'executor' | 'amount' | 'proverTip' | 'relayerTip' | 'daiForGas'>,
): bigint {
  return withdrawalNetAmount(args.amount, args.proverTip, args.executor.fee) - args.relayerTip - (args.daiForGas ?? 0n);
}

function daiToEthSteps(args: SwapWithdrawalArgs, minEthOut: bigint, recipient: Address): MultiStepStep[] {
  const { adapters, markets } = args;
  return [
    adapterStep(adapters.uniswapV3.toString(), UniswapV3AdapterAbi, 'uniswapV3ExactIn', [
      uniswapV3Path([markets.dai.toString(), markets.weth.toString()], [UNISWAP_V3_FEE]),
      ALL_BALANCE,
      minEthOut,
      adapters.weth.toString(),
    ]),
    adapterStep(adapters.weth.toString(), WethAdapterAbi, 'unwrapWeth', [ALL_BALANCE, recipient]),
  ];
}

/** The steps of `route`, and the contract that gets the DAI for them. */
function routeSteps(
  args: SwapWithdrawalArgs,
  minOut: bigint,
  recipient: Address,
): { firstHop: Address; steps: MultiStepStep[] } {
  const { adapters, markets } = args;
  switch (args.route) {
    case SwapRoute.DAI:
      return { firstHop: recipient, steps: [] };
    case SwapRoute.USDC:
      return {
        firstHop: adapters.makerPsm.toString(),
        steps: [
          adapterStep(adapters.makerPsm.toString(), MakerPsmAdapterAbi, 'psmBuyGem', [
            markets.makerPsm.toString(),
            ALL_BALANCE,
            minOut,
            recipient,
          ]),
        ],
      };
    case SwapRoute.USDT:
      return {
        firstHop: adapters.curve.toString(),
        steps: [
          adapterStep(adapters.curve.toString(), CurveAdapterAbi, 'curveExchange', [
            markets.threePool.toString(),
            THREE_POOL_DAI_INDEX,
            THREE_POOL_USDT_INDEX,
            ALL_BALANCE,
            minOut,
            recipient,
          ]),
        ],
      };
    case SwapRoute.ETH:
      // `minOut` bounds the whole route, so the USDC hop takes any amount.
      return {
        firstHop: adapters.makerPsm.toString(),
        steps: [
          adapterStep(adapters.makerPsm.toString(), MakerPsmAdapterAbi, 'psmBuyGem', [
            markets.makerPsm.toString(),
            ALL_BALANCE,
            0n,
            adapters.uniswapV3.toString(),
          ]),
          adapterStep(adapters.uniswapV3.toString(), UniswapV3AdapterAbi, 'uniswapV3ExactIn', [
            uniswapV3Path([markets.usdc.toString(), markets.weth.toString()], [UNISWAP_V3_FEE]),
            ALL_BALANCE,
            minOut,
            adapters.weth.toString(),
          ]),
          adapterStep(adapters.weth.toString(), WethAdapterAbi, 'unwrapWeth', [ALL_BALANCE, recipient]),
        ],
      };
    default:
      throw new Error(`Unknown swap route ${args.route}`);
  }
}

function assertSwapWithdrawal(args: SwapWithdrawalArgs & { daiForGas: bigint; minEthForGas: bigint }): void {
  if (args.l1Recipient.isZero()) {
    throw new Error('l1Recipient must not be the zero address');
  }
  if (args.route === SwapRoute.DAI ? args.minOut !== undefined : args.minOut === undefined) {
    throw new Error('minOut must be given on every route but DAI, and only there');
  }
  if (args.minOut !== undefined && args.minOut < 0n) {
    throw new Error(`minOut (${args.minOut}) must not be negative`);
  }
  if (args.daiForGas < 0n || args.daiForGas > MAX_DAI_FOR_GAS) {
    throw new Error(`daiForGas (${args.daiForGas}) must be between 0 and MAX_DAI_FOR_GAS (${MAX_DAI_FOR_GAS})`);
  }
  if (args.daiForGas > 0n && args.route === SwapRoute.ETH) {
    throw new Error('daiForGas must be 0 on the ETH route, which already pays ETH');
  }
  if (args.minEthForGas < 0n) {
    throw new Error(`minEthForGas (${args.minEthForGas}) must not be negative`);
  }
  if (args.minEthForGas > 0n && args.daiForGas === 0n) {
    throw new Error('minEthForGas must be 0 when daiForGas is 0, because the withdrawal then does no gas swap');
  }
  if (swapRouteAmountIn(args) <= 0n) {
    throw new Error(
      `relayerTip (${args.relayerTip}) plus daiForGas (${args.daiForGas}) must be below ` +
        'amount - proverTip - withdrawalFee, so that the route gets DAI to swap',
    );
  }
}
