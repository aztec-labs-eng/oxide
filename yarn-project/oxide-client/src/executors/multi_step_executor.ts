import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type MultiStepStep,
  type MultiStepTransfer,
  decodeMultiStepPayload,
  encodeMultiStepPayload,
} from '@oxide/l1-contracts/multi_step_executor.js';
import { withdrawalNetAmount } from '@oxide/oxide-lib/executor.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';

import {
  type Address,
  type Hex,
  encodeAbiParameters,
  hexToBytes,
  keccak256,
  parseAbiParameters,
  stringToHex,
} from 'viem';

import type { WithdrawOperation } from '../l2_operations.js';
import type { FinalizationRequestBroadcastParams } from '../withdrawal_finalization_request.js';
import type { WithdrawalExecutor } from './withdrawal_executor.js';

/** The withdrawal fields that {@link deriveMultiStepRecoverySalt} reads. The recovery data of the withdrawal holds them. */
export interface MultiStepRecoverySaltFields {
  relayerTip: bigint;
  remainderRecipient: Address;
  transfers: MultiStepTransfer[];
  steps: MultiStepStep[];
  amount: bigint;
  proverTip: bigint;
}

export interface MultiStepWithdrawalArgs extends Omit<MultiStepRecoverySaltFields, 'amount' | 'proverTip'> {
  from: AztecAddress;
  /** The deployment's `MultiStepExecutor`. */
  executor: WithdrawalExecutor;
  amount: bigint;
  proverTip: bigint;
  /** Signs `recover` if the calls cannot run: ERC-1271 if it has code, else an EOA `personal_sign`. */
  recoveryAccount: EthAddress;
  /**
   * Derives the recovery salt with {@link deriveMultiStepRecoverySalt}, so that a wallet restored from its seed can
   * derive it again. Without it, the build uses fresh randomness.
   */
  walletSecret?: Fr;
  finalizationRequestBroadcastParams?: FinalizationRequestBroadcastParams;
  recoveryMemo?: Buffer;
  authwitNonce?: Fr;
}

export interface MultiStepWithdrawal {
  /** Pass in `submit`'s `operations`: the withdrawal through the `MultiStepExecutor`. */
  operation: WithdrawOperation;
  /** `recover` needs it, and nothing on chain reveals it. */
  recoverySalt: Fr;
}

/**
 * A withdrawal through the `MultiStepExecutor`. In the transaction that finalizes the withdrawal, the executor pays its
 * fee, pays `relayerTip` to the relayer, makes the transfers, sends the rest to `remainderRecipient`, and then makes
 * the calls. Throws when the relayer tip and the transfers are more than the executor keeps after its fee.
 */
export function buildMultiStepWithdrawal(args: MultiStepWithdrawalArgs): MultiStepWithdrawal {
  for (const [name, value] of [
    ['relayerTip', args.relayerTip],
    ['proverTip', args.proverTip],
  ] as const) {
    if (value < 0n) {
      throw new Error(`${name} (${value}) must not be negative`);
    }
  }
  const netAmount = withdrawalNetAmount(args.amount, args.proverTip, args.executor.fee);
  const fixedSpend = args.transfers.reduce((sum, t) => sum + t.amount, args.relayerTip);
  if (fixedSpend > netAmount) {
    throw new Error(
      `relayerTip plus the transfers (${fixedSpend}) must not exceed amount - proverTip - withdrawalFee (${netAmount})`,
    );
  }
  const recoverySalt = args.walletSecret ? deriveMultiStepRecoverySalt(args.walletSecret, args) : Fr.random();
  const userPayload = encodeMultiStepPayload({
    relayerTip: args.relayerTip,
    recoveryCommitment: deriveRecoveryCommitment(recoverySalt, args.recoveryAccount).toString(),
    remainderRecipient: args.remainderRecipient,
    transfers: args.transfers,
    steps: args.steps,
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
      recoveryMemo: args.recoveryMemo,
      authwitNonce: args.authwitNonce,
    },
    recoverySalt,
  };
}

const MULTI_STEP_RECOVERY_SALT_DOMAIN = keccak256(stringToHex('oxide.multi-step-executor.recovery-salt'));
const MULTI_STEP_RECOVERY_SALT_PARAMETERS = parseAbiParameters(
  'bytes32, bytes32, uint256, uint256, uint256, address, (uint256 amount, address recipient)[], (address target, bytes data)[]',
);

/**
 * The recovery salt of a multi-step withdrawal, derived from a wallet secret and the withdrawal fields. Two withdrawals
 * get the same salt only when all the fields are equal, and such withdrawals already show the same transfers and calls,
 * so their equal recovery commitments link nothing new.
 */
export function deriveMultiStepRecoverySalt(walletSecret: Fr, fields: MultiStepRecoverySaltFields): Fr {
  const hash = keccak256(
    encodeAbiParameters(MULTI_STEP_RECOVERY_SALT_PARAMETERS, [
      MULTI_STEP_RECOVERY_SALT_DOMAIN,
      walletSecret.toString() as Hex,
      fields.amount,
      fields.proverTip,
      fields.relayerTip,
      fields.remainderRecipient,
      fields.transfers,
      fields.steps,
    ]),
  );
  return Fr.fromBufferReduce(Buffer.from(hexToBytes(hash)));
}

/** The {@link deriveMultiStepRecoverySalt} fields of a multi-step withdrawal, read from its finalization data. */
export function multiStepRecoverySaltFields(finalizationData: WithdrawalFinalizationData): MultiStepRecoverySaltFields {
  const { relayerTip, remainderRecipient, transfers, steps } = decodeMultiStepPayload(finalizationData.userPayload);
  return {
    relayerTip,
    remainderRecipient,
    transfers,
    steps,
    amount: finalizationData.amount,
    proverTip: finalizationData.proverTip,
  };
}
