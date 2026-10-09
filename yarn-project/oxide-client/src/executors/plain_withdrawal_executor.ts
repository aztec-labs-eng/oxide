import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { Fr } from '@aztec-labs/aztec.js/fields';

import { assertPlainWithdrawalTip, encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import type { WithdrawOperation } from '../l2_operations.js';
import type { FinalizationRequestBroadcastParams } from '../withdrawal_finalization_request.js';

export interface PlainWithdrawalArgs {
  from: AztecAddress;
  /** The deployment's `PlainWithdrawalExecutor`. */
  executor: EthAddress;
  recipient: EthAddress;
  /** The executor pays it to the relayer that finalizes the withdrawal on L1. 0 for self-relay. */
  relayerTip: bigint;
  amount: bigint;
  proverTip: bigint;
  finalizationRequestBroadcastParams?: FinalizationRequestBroadcastParams;
  meta?: Buffer;
  authwitNonce?: Fr;
}

/**
 * A withdrawal through the `PlainWithdrawalExecutor`. The executor pays `relayerTip` to the relayer and the rest to
 * `recipient`. Throws on a zero recipient, or when `relayerTip` is more than the executor gets. The executor call
 * reverts on L1 for such a withdrawal, and nobody can release it.
 */
export function buildPlainWithdrawal(args: PlainWithdrawalArgs): WithdrawOperation {
  assertPlainWithdrawalTip(args.amount, args.proverTip, args.relayerTip);
  return {
    kind: 'withdraw',
    from: args.from,
    executor: args.executor,
    userPayload: encodePlainWithdrawalPayload({ recipient: args.recipient, relayerTip: args.relayerTip }),
    amount: args.amount,
    proverTip: args.proverTip,
    meta: args.meta,
    finalizationRequestBroadcastParams: args.finalizationRequestBroadcastParams,
    authwitNonce: args.authwitNonce,
  };
}
