import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  ALL_BALANCE,
  type MultiStepTransfer,
  PortalDepositAdapterAbi,
  UniswapV3AdapterAbi,
  adapterStep,
  uniswapV3Path,
} from '@oxide/l1-contracts/multi_step_executor.js';
import { withdrawalNetAmount } from '@oxide/oxide-lib/executor.js';

import type { Hex } from 'viem';

import {
  type MultiStepWithdrawal,
  type MultiStepWithdrawalArgs,
  buildMultiStepWithdrawal,
} from './multi_step_executor.js';

/** The `MultiStepExecutor` adapters that a bridge swap calls. */
export interface BridgeSwapAdapters {
  uniswapV3: EthAddress;
  portalDeposit: EthAddress;
}

/** A Uniswap V3 path from the source portal's token to the destination portal's token. */
export interface BridgeSwapPath {
  tokens: EthAddress[];
  fees: number[];
}

export interface BridgeSwapArgs extends Omit<MultiStepWithdrawalArgs, 'remainderRecipient' | 'transfers' | 'steps'> {
  adapters: BridgeSwapAdapters;
  path: BridgeSwapPath;
  /** The portal that the swap output is deposited into. Its token must be the last token of `path`. */
  destinationPortal: EthAddress;
  /** The owner commitment of the deposit. The swapper claims the deposit on L2 with it. */
  recipientCommitment: Hex;
  /** The least that the swap must pay, in the smallest unit of the destination token, else the finalization reverts. */
  minOut: bigint;
  /** A fixed amount of the source token that the executor sends before the swap, such as a wallet fee. */
  feeTransfer?: MultiStepTransfer;
}

/**
 * A withdrawal from one bridge that lands as a deposit in another. In the transaction that finalizes the withdrawal,
 * the executor pays its fee, `relayerTip` and `feeTransfer`, swaps the rest along `path`, and deposits the output into
 * `destinationPortal` for `recipientCommitment`. The L1 transaction shows both bridges and the amounts, but not the
 * owner of either side.
 */
export function buildBridgeSwap(args: BridgeSwapArgs): MultiStepWithdrawal {
  assertBridgeSwap(args);
  const portalDepositAdapter = args.adapters.portalDeposit.toString();
  return buildMultiStepWithdrawal({
    ...args,
    remainderRecipient: args.adapters.uniswapV3.toString(),
    transfers: args.feeTransfer && args.feeTransfer.amount > 0n ? [args.feeTransfer] : [],
    steps: [
      adapterStep(args.adapters.uniswapV3.toString(), UniswapV3AdapterAbi, 'uniswapV3ExactIn', [
        uniswapV3Path(
          args.path.tokens.map(token => token.toString()),
          args.path.fees,
        ),
        ALL_BALANCE,
        args.minOut,
        portalDepositAdapter,
      ]),
      adapterStep(portalDepositAdapter, PortalDepositAdapterAbi, 'portalDeposit', [
        args.destinationPortal.toString(),
        ALL_BALANCE,
        args.recipientCommitment,
      ]),
    ],
  });
}

/** The source token that a bridge swap swaps: what the executor keeps after its fee, the tip and the fee transfer. */
export function bridgeSwapAmountIn(
  args: Pick<BridgeSwapArgs, 'executor' | 'amount' | 'proverTip' | 'relayerTip' | 'feeTransfer'>,
): bigint {
  return (
    withdrawalNetAmount(args.amount, args.proverTip, args.executor.fee) -
    args.relayerTip -
    (args.feeTransfer?.amount ?? 0n)
  );
}

function assertBridgeSwap(args: BridgeSwapArgs): void {
  if (args.path.tokens.length < 2) {
    throw new Error('A bridge swap path must have at least two tokens');
  }
  if (args.path.tokens[0].equals(args.path.tokens[args.path.tokens.length - 1])) {
    throw new Error('A bridge swap path must end in another token than it starts with');
  }
  if (args.minOut <= 0n) {
    throw new Error(`minOut (${args.minOut}) must be positive`);
  }
  if (BigInt(args.recipientCommitment) === 0n) {
    throw new Error('recipientCommitment must be nonzero, else the portal rejects the deposit');
  }
  if (args.feeTransfer && args.feeTransfer.amount < 0n) {
    throw new Error(`The fee transfer (${args.feeTransfer.amount}) must not be negative`);
  }
  if (bridgeSwapAmountIn(args) <= 0n) {
    throw new Error('The relayer tip and the fee transfer must leave the swap something to swap');
  }
}
