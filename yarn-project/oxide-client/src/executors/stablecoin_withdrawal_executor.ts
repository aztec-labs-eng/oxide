import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { StablecoinWithdrawalExecutorAbi } from '@oxide/l1-contracts/artifacts.js';
import { MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts/deposit_tokens.js';
import {
  assertStablecoinWithdrawalTip,
  encodeStablecoinWithdrawalPayload,
  encodeStablecoinWithdrawalPayload,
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

/** The tokens that the `StablecoinWithdrawalExecutor` pays besides DAI. Only on mainnet, where its swaps exist. */
export const STABLECOIN_OUTPUT_TOKENS = [MAINNET_USDC, MAINNET_USDT] as const;

export interface StablecoinWithdrawalArgs extends StablecoinWithdrawalArgs {
  /** USDC or USDT. */
  outputToken: EthAddress;
  /** The least `outputToken`, in its own decimals, that `recipient` gets. Below it, the withdrawal waits for `recover`. */
  minOut: bigint;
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
 * A withdrawal through the `StablecoinWithdrawalExecutor` that pays `recipient` in USDC or USDT, on mainnet only. Throws as
 * {@link buildStablecoinWithdrawal} does, on another output token, because the executor reverts on it, on a zero `minOut`,
 * because the swap then has no price protection, and on a zero `recoveryAccount`, because only that account can sign
 * `recover`.
 */
export function buildStablecoinWithdrawal(args: StablecoinWithdrawalArgs): StablecoinWithdrawal {
  assertStablecoinWithdrawalTip(args.amount, args.proverTip, args.relayerTip, args.executor.fee);
  if (!STABLECOIN_OUTPUT_TOKENS.some(token => token.equals(args.outputToken))) {
    throw new Error(`The stablecoin withdrawal executor pays only USDC or USDT besides DAI, not ${args.outputToken}`);
  }
  if (args.minOut <= 0n) {
    throw new Error('A zero minOut leaves the swap with no price protection');
  }
  if (args.recoveryAccount.isZero()) {
    throw new Error('A zero recoveryAccount cannot sign recover, so stuck funds would be lost');
  }
  const recoverySalt = args.recoverySalt ?? Fr.random();
  const userPayload = encodeStablecoinWithdrawalPayload({
    recipient: args.recipient,
    relayerTip: args.relayerTip,
    outputToken: args.outputToken,
    minOut: args.minOut,
    recoveryCommitment: deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString() as Hex,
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
