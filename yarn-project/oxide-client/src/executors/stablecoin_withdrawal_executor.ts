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
 * A DAI exit. `recipient` gets the amount less the prover tip, the executor fee and `relayerTip`. For USDC or USDT, or
 * for DAI with ETH for gas, use {@link buildStablecoinWithdrawal}. Throws on input that the executor rejects, because
 * nobody could then finalize the withdrawal.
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

/** The output tokens of {@link buildStablecoinWithdrawal}. Mainnet only. */
export const STABLECOIN_OUTPUT_TOKENS = [MAINNET_DAI, MAINNET_USDC, MAINNET_USDT] as const;

const STABLECOIN_ROUTES: readonly [EthAddress, StablecoinWithdrawalRoute][] = [
  [MAINNET_DAI, StablecoinWithdrawalRoute.DAI],
  [MAINNET_USDC, StablecoinWithdrawalRoute.USDC],
  [MAINNET_USDT, StablecoinWithdrawalRoute.USDT],
];

/** The most `daiForGas` of one withdrawal. */
export const MAX_DAI_FOR_GAS = 50n * 10n ** 18n;

export interface StablecoinWithdrawalArgs extends StablecoinWithdrawalArgs {
  /** DAI, USDC or USDT. */
  outputToken: EthAddress;
  /**
   * Required for USDC and USDT. Omit it for DAI. The least `outputToken`, in its decimals, that `recipient` gets from
   * the amount after the prover tip, the fee, `relayerTip` and `daiForGas`. If the swap gives less, the withdrawal waits
   * for `recover`.
   */
  minOut?: bigint;
  /**
   * DAI to pay as ETH, so that a new `recipient` can pay for gas. At most {@link MAX_DAI_FOR_GAS}, 0 if omitted. ETH is
   * not guaranteed: if the swap price is more than 2% under the ETH/USD feed, `recipient` gets this DAI in
   * `outputToken`. If `recipient` rejects ETH, the withdrawal waits for `recover`.
   */
  daiForGas?: bigint;
  /** Signs `recover` if the payout fails. ERC-1271 if it has code, else `personal_sign`. */
  recoveryAccount: EthAddress;
  /**
   * Random if omitted. Use a new salt for each withdrawal. `recover` needs it and nothing on chain shows it, so derive it
   * from the wallet keys or keep it in `recoveryMemo`.
   */
  recoverySalt?: Fr;
}

export interface StablecoinWithdrawal {
  operation: WithdrawOperation;
  /** Keep it: `recover` needs it. */
  recoverySalt: Fr;
}

/**
 * A USDC or USDT exit, or a DAI exit with ETH for gas. Mainnet only. If the payout fails, the withdrawal waits until
 * `recoveryAccount` signs `recover`, which pays the DAI to an address that it picks. Throws on input that the executor
 * rejects, or that leaves the swap with no price protection.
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
