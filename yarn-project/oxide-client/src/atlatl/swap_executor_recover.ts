import type { Fr } from '@aztec-labs/aztec.js/fields';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { type SwapExecutorWithdrawArgs, swapExecutorRecoveryDigest } from '@oxide/l1-contracts/swap_on_withdraw.js';

import type { Hex } from 'viem';

import type { WithdrawalPortalContext } from '../utils/withdrawal.js';
import type { WithdrawalInTx } from '../withdrawal_in_tx.js';
import { buildPortalWithdrawArgs } from './withdrawal_finalization.js';

/**
 * Prepare `SwapExecutor.recover` for a swap withdrawal whose swap cannot run, for example one that the owner
 * recovered from its recovery chunk. Returns the portal arguments and the digest that the recovery account signs.
 * Encode the call with `encodeSwapExecutorRecover`. `archiveRoot` is as for {@link buildPortalWithdrawArgs}.
 */
export async function prepareSwapExecutorRecover(
  ctx: WithdrawalPortalContext,
  args: {
    withdrawal: WithdrawalInTx;
    archiveRoot: Fr;
    /** Gets the DAI that the portal pays the executor, less the executor fee. */
    target: EthAddress;
    /** The last timestamp at which the signature is valid. */
    deadline: bigint;
  },
): Promise<{ withdrawArgs: SwapExecutorWithdrawArgs; digest: Hex }> {
  // `recover` pays no tip, so the executor ignores the relayer payload.
  const withdrawArgs = await buildPortalWithdrawArgs(ctx, {
    withdrawal: args.withdrawal,
    archiveRoot: args.archiveRoot,
    relayerPayload: Buffer.alloc(0),
  });
  const digest = swapExecutorRecoveryDigest(
    withdrawArgs.content.executor,
    ctx.portal.getChainId(),
    withdrawArgs.withdrawalId,
    args.target.toString(),
    args.deadline,
  );
  return { withdrawArgs, digest };
}
