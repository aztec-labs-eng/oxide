import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  MAX_DAI_FOR_GAS,
  SwapRoute,
  decodeSwapWithdrawalPayload,
  encodeSwapWithdrawalPayload,
} from '@oxide/l1-contracts/swap_on_withdraw.js';
import { withdrawalNetAmount } from '@oxide/oxide-lib/executor.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import { type Hex, encodeAbiParameters, hexToBytes, keccak256, parseAbiParameters, stringToHex } from 'viem';

import type { WithdrawOperation } from '../l2_operations.js';
import type { FinalizationRequestBroadcastParams } from '../withdrawal_finalization_request.js';
import type { WithdrawalExecutor } from './plain_withdrawal_executor.js';

export interface SwapWithdrawalArgs {
  from: AztecAddress;
  /** The deployment's `SwapExecutor`. */
  executor: WithdrawalExecutor;
  route: SwapRoute;
  /** Final L1 recipient of the swap output. It must accept ETH on the ETH route, and when `daiForGas` is above 0. */
  l1Recipient: EthAddress;
  /** DAI that the executor swaps to ETH for `l1Recipient` before the route. At most `MAX_DAI_FOR_GAS`. Defaults to 0. */
  daiForGas?: bigint;
  /**
   * The least ETH that the `daiForGas` swap must pay, else the finalization reverts. It must be 0 when `daiForGas` is
   * 0. Defaults to 0.
   */
  minEthForGas?: bigint;
  /**
   * The executor pays it to the relayer that finalizes the withdrawal on L1. 0 for self-relay. A relayer finalizes the
   * withdrawal only when the tip pays for the swap gas, which is more than the gas of a plain withdrawal.
   */
  relayerTip: bigint;
  amount: bigint;
  proverTip: bigint;
  /** Signs `withdrawInDai` if the swap cannot run: ERC-1271 if it has code, else an EOA `personal_sign`. */
  recoveryAccount: EthAddress;
  /**
   * Secret that hides `recoveryAccount` in the user payload. Derive it with {@link deriveSwapRecoverySalt}, so that a
   * wallet restored from its seed can derive it again. If you do not give it, the build uses fresh randomness.
   */
  recoverySalt?: Fr;
  finalizationRequestBroadcastParams?: FinalizationRequestBroadcastParams;
  authwitNonce?: Fr;
}

export interface SwapWithdrawal {
  /** Pass in `submit`'s `operations`: the withdrawal through the `SwapExecutor`. */
  operation: WithdrawOperation;
  /** `withdrawInDai` needs it, and nothing on chain reveals it. */
  recoverySalt: Fr;
}

/**
 * A withdrawal through the shared `SwapExecutor`. In the transaction that finalizes the withdrawal, the executor pays
 * its fee to its beneficiary, `relayerTip` to the relayer, swaps `daiForGas` to ETH, and swaps the rest along `route`
 * for `l1Recipient`. Throws on a value that makes the executor revert.
 */
export function buildSwapWithdrawal(args: SwapWithdrawalArgs): SwapWithdrawal {
  const { daiForGas = 0n, minEthForGas = 0n, recoverySalt = Fr.random() } = args;
  assertSwapWithdrawal({ ...args, daiForGas, minEthForGas });
  const userPayload = encodeSwapWithdrawalPayload({
    route: args.route,
    recipient: args.l1Recipient.toString(),
    daiForGas,
    minEthForGas,
    recoveryCommitment: deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString(),
    relayerTip: args.relayerTip,
  });
  return {
    operation: {
      kind: 'withdraw',
      from: args.from,
      executor: args.executor.address,
      userPayload,
      amount: args.amount,
      proverTip: args.proverTip,
      finalizationRequestBroadcastParams: args.finalizationRequestBroadcastParams,
      authwitNonce: args.authwitNonce,
    },
    recoverySalt,
  };
}

/** The withdrawal fields that {@link deriveSwapRecoverySalt} reads. The recovery chunk of the withdrawal holds them. */
export interface SwapRecoverySaltFields {
  route: SwapRoute;
  recipient: EthAddress;
  daiForGas: bigint;
  minEthForGas: bigint;
  relayerTip: bigint;
  amount: bigint;
  proverTip: bigint;
}

const SWAP_RECOVERY_SALT_DOMAIN = keccak256(stringToHex('oxide.swap-executor.recovery-salt'));

/**
 * The recovery salt of a swap withdrawal, derived from a wallet secret and the withdrawal fields. A wallet restored
 * from its seed reads the fields from the recovered withdrawal ({@link swapRecoverySaltFields}) and derives the salt
 * again. Two withdrawals get the same salt only when all the fields are equal, and such withdrawals already show the
 * same recipient, so their equal recovery commitments link nothing new.
 */
export function deriveSwapRecoverySalt(walletSecret: Fr, fields: SwapRecoverySaltFields): Fr {
  const hash = keccak256(
    encodeAbiParameters(
      parseAbiParameters('bytes32, bytes32, uint8, address, uint128, uint128, uint128, uint128, uint128'),
      [
        SWAP_RECOVERY_SALT_DOMAIN,
        walletSecret.toString() as Hex,
        fields.route,
        fields.recipient.toString(),
        fields.daiForGas,
        fields.minEthForGas,
        fields.relayerTip,
        fields.amount,
        fields.proverTip,
      ],
    ),
  );
  return Fr.fromBufferReduce(Buffer.from(hexToBytes(hash)));
}

/** The {@link deriveSwapRecoverySalt} fields of a swap withdrawal, read from its finalization data. */
export function swapRecoverySaltFields(finalizationData: WithdrawalFinalizationData): SwapRecoverySaltFields {
  const payload = decodeSwapWithdrawalPayload(finalizationData.userPayload);
  return {
    route: payload.route,
    recipient: EthAddress.fromString(payload.recipient),
    daiForGas: payload.daiForGas,
    minEthForGas: payload.minEthForGas,
    relayerTip: payload.relayerTip,
    amount: finalizationData.amount,
    proverTip: finalizationData.proverTip,
  };
}

function assertSwapWithdrawal(
  args: Pick<SwapWithdrawalArgs, 'executor' | 'route' | 'l1Recipient' | 'relayerTip' | 'amount' | 'proverTip'> & {
    daiForGas: bigint;
    minEthForGas: bigint;
  },
): void {
  if (args.l1Recipient.isZero()) {
    throw new Error('l1Recipient must not be the zero address');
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
    throw new Error('minEthForGas must be 0 when daiForGas is 0, because the executor then does no gas swap');
  }
  if (args.relayerTip < 0n) {
    throw new Error(`relayerTip (${args.relayerTip}) must not be negative`);
  }
  if (args.proverTip < 0n) {
    throw new Error(`proverTip (${args.proverTip}) must not be negative`);
  }
  const netAmount = withdrawalNetAmount(args.amount, args.proverTip, args.executor.fee);
  if (args.relayerTip + args.daiForGas > netAmount) {
    throw new Error(
      `relayerTip (${args.relayerTip}) plus daiForGas (${args.daiForGas}) must not exceed ` +
        `amount - proverTip - withdrawalFee (${netAmount})`,
    );
  }
}
