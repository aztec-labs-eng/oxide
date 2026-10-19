import type { Fr } from '@aztec-labs/aztec.js/fields';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { PortalWithdrawArgs } from '@oxide/l1-contracts/oxide_portal.js';
import { swapExecutorRecoveryDigest } from '@oxide/l1-contracts/swap_on_withdraw.js';

import type { Hex } from 'viem';

import type { WithdrawalPortalContext } from '../utils/withdrawal.js';
import type { WithdrawalInTx } from '../withdrawal_in_tx.js';
import { buildWithdrawalFinalizationArgs } from './withdrawal_finalization.js';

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
): Promise<{ withdrawArgs: PortalWithdrawArgs; digest: Hex }> {
  // `recover` pays no tip, so the executor ignores the relayer payload.
  const withdrawArgs = await buildWithdrawalFinalizationArgs(ctx, {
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
