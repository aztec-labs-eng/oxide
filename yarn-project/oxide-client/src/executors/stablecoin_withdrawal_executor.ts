import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { StablecoinWithdrawalExecutorAbi } from '@oxide/l1-contracts/artifacts.js';
import { MAINNET_DAI, MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts/deposit_tokens.js';
import {
  StablecoinWithdrawalRoute,
  assertStablecoinWithdrawalTip,
  encodeStablecoinWithdrawalPayload,
  encodeStablecoinWithdrawalPayload,
  stablecoinWithdrawalNetAmount,
} from '@oxide/oxide-lib/stablecoin_withdrawal_executor.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import type { Hex, PublicClient } from 'viem';

import type { WithdrawOperation } from '../l2_operations.js';
import type { FinalizationRequestBroadcastParams } from '../withdrawal_finalization_request.js';

/** Reads the fee that `executor` takes from each withdrawal */
export function readStablecoinWithdrawalFee(
  client: Pick<PublicClient, 'readContract'>,
  executor: EthAddress,
): Promise<bigint> {
  return client.readContract({
    address: executor.toString(),
    abi: StablecoinWithdrawalExecutorAbi,
    functionName: 'FEE',
  });
}

/** A withdrawal executor and the fee that it takes from each withdrawal. */
export interface WithdrawalExecutor {
  address: EthAddress;
  fee: bigint;
}

export interface StablecoinWithdrawalArgs {
  from: AztecAddress;
  /** The deployment's `StablecoinWithdrawalExecutor`. */
  executor: WithdrawalExecutor;
  recipient: EthAddress;
  /** The executor pays it to the relayer that finalizes the withdrawal on L1. 0 for self-relay. */
  relayerTip: bigint;
  amount: bigint;
  proverTip: bigint;
  finalizationRequestBroadcastParams?: FinalizationRequestBroadcastParams;
  recoveryMemo?: Buffer;
  authwitNonce?: Fr;
}

/**
 * A withdrawal through the `StablecoinWithdrawalExecutor`. The executor pays its fee to its beneficiary,
 * `relayerTip` to the relayer, and the rest to `recipient`. Throws on a zero recipient, or when `relayerTip` is more
 * than the executor keeps after the fee. The executor call reverts on L1 for such a withdrawal, and nobody can release
 * it.
 */
export function buildStablecoinWithdrawal(args: StablecoinWithdrawalArgs): WithdrawOperation {
  assertStablecoinWithdrawalTip(args.amount, args.proverTip, args.relayerTip, args.executor.fee);
  return {
    kind: 'withdraw',
    from: args.from,
    executor: args.executor.address,
    userPayload: encodeStablecoinWithdrawalPayload({ recipient: args.recipient, relayerTip: args.relayerTip }),
    amount: args.amount,
    proverTip: args.proverTip,
    finalizationRequestBroadcastParams: args.finalizationRequestBroadcastParams,
    recoveryMemo: args.recoveryMemo,
    authwitNonce: args.authwitNonce,
  };
}

/** The tokens that a stablecoin withdrawal can pay. Only on mainnet, where the executor's swaps exist. */
export const STABLECOIN_OUTPUT_TOKENS = [MAINNET_DAI, MAINNET_USDC, MAINNET_USDT] as const;

const STABLECOIN_ROUTES: readonly [EthAddress, StablecoinWithdrawalRoute][] = [
  [MAINNET_DAI, StablecoinWithdrawalRoute.DAI],
  [MAINNET_USDC, StablecoinWithdrawalRoute.USDC],
  [MAINNET_USDT, StablecoinWithdrawalRoute.USDT],
];

/** The most DAI that the `StablecoinWithdrawalExecutor` swaps to ETH for the recipient of one withdrawal. */
export const MAX_DAI_FOR_GAS = 50n * 10n ** 18n;

export interface StablecoinWithdrawalArgs extends StablecoinWithdrawalArgs {
  /** DAI, USDC or USDT. */
  outputToken: EthAddress;
  /**
   * The least `outputToken`, in its own decimals, that `recipient` gets. Below it, the withdrawal waits for `recover`.
   * Required for USDC and USDT. Compute it on the amount that is left after the prover tip, the fee, `relayerTip` and
   * `daiForGas`. Omit it for DAI, because the executor pays DAI as is and does not read it.
   */
  minOut?: bigint;
  /**
   * The DAI, at most {@link MAX_DAI_FOR_GAS}, that the executor swaps to ETH for `recipient` in the same transaction, so
   * that a new address can pay for gas. 0 if omitted. If the swap gives less than the ETH/USD feed value less 2%, or if
   * the feed price is not valid or not recent, the executor does not swap. It then pays this DAI in `outputToken` too,
   * and `recipient` gets no ETH. If `recipient` does not accept ETH, the withdrawal waits for `recover`.
   */
  daiForGas?: bigint;
  /** Signs `recover`: ERC-1271 if it has code, else `personal_sign`. */
  recoveryAccount: EthAddress;
  /**
   * Hides `recoveryAccount` in the payload. Fresh randomness if omitted. Do not use one salt for two withdrawals. A
   * wallet that must recover after a restore derives the salt from its keys, or stores the returned salt in
   * `recoveryMemo`, because nothing on chain reveals it.
   */
  recoverySalt?: Fr;
}

export interface StablecoinWithdrawal {
  operation: WithdrawOperation;
  /** Recovery needs it, and nothing on chain reveals it. */
  recoverySalt: Fr;
}

/**
 * A withdrawal through the `StablecoinWithdrawalExecutor` that pays `recipient` in DAI, USDC or USDT, with an optional ETH
 * gas share, on mainnet only. Throws as {@link buildStablecoinWithdrawal} does. Also throws on:
 * - another output token, because the executor reverts on it;
 * - a zero `minOut` for USDC or USDT, because the swap then has no price protection;
 * - a `minOut` for DAI, because the executor does not read it;
 * - a `daiForGas` above {@link MAX_DAI_FOR_GAS}, or above the amount that is left after the fee and `relayerTip`,
 *   because the executor reverts;
 * - a zero `recoveryAccount`, because only that account can sign `recover`.
 */
export function buildStablecoinWithdrawal(args: StablecoinWithdrawalArgs): StablecoinWithdrawal {
  const minOut = args.minOut ?? 0n;
  const daiForGas = args.daiForGas ?? 0n;
  assertStablecoinWithdrawalTip(args.amount, args.proverTip, args.relayerTip, args.executor.fee);
  const route = STABLECOIN_ROUTES.find(([token]) => token.equals(args.outputToken))?.[1];
  if (route === undefined) {
    throw new Error(`The stablecoin withdrawal executor pays only DAI, USDC or USDT, not ${args.outputToken}`);
  }
  if (route === StablecoinWithdrawalRoute.DAI) {
    if (minOut !== 0n) {
      throw new Error('The executor pays DAI as is and does not read minOut, so a DAI payout takes no minOut');
    }
  } else if (minOut <= 0n) {
    throw new Error('A zero minOut leaves the swap with no price protection');
  }
  if (daiForGas > MAX_DAI_FOR_GAS) {
    throw new Error(`daiForGas ${daiForGas} is above the executor maximum of ${MAX_DAI_FOR_GAS}`);
  }
  const netAmount = stablecoinWithdrawalNetAmount(args.amount, args.proverTip, args.executor.fee);
  if (args.relayerTip + daiForGas > netAmount) {
    throw new Error(
      `Relayer tip ${args.relayerTip} and daiForGas ${daiForGas} exceed the amount after the fee ${netAmount}`,
    );
  }
  if (args.recoveryAccount.isZero()) {
    throw new Error('A zero recoveryAccount cannot sign recover, so stuck funds would be lost');
  }
  const recoverySalt = args.recoverySalt ?? Fr.random();
  const userPayload = encodeStablecoinWithdrawalPayload({
    recipient: args.recipient,
    relayerTip: args.relayerTip,
    route,
    minOut,
    recoveryCommitment: deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString() as Hex,
    daiForGas,
  });
  const operation: WithdrawOperation = {
    kind: 'withdraw',
    from: args.from,
    executor: args.executor.address,
    userPayload,
    amount: args.amount,
    proverTip: args.proverTip,
    finalizationRequestBroadcastParams: args.finalizationRequestBroadcastParams,
    recoveryMemo: args.recoveryMemo,
    authwitNonce: args.authwitNonce,
  };
  return { operation, recoverySalt };
}
