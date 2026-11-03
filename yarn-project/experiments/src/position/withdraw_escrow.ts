import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { WithdrawalExecutor } from '@oxide/oxide-client/executors/plain_withdrawal_executor.js';
import {
  type EscrowWithdrawal,
  type EscrowWithdrawalArgs,
  buildEscrowWithdrawal,
} from '@oxide/oxide-client/withdraw_escrows/escrow_withdrawal.js';

import type { Hex } from 'viem';

import {
  type PositionDirection,
  type PositionEscrowArgs,
  encodePositionEscrowArgs,
  encodePositionEscrowDeploy,
  positionEscrowFundingAsset,
} from './position_escrow.js';

export interface PositionEscrowWithdrawalArgs extends Omit<EscrowWithdrawalArgs, 'plainWithdrawalExecutor' | 'dai'> {
  positionEscrowFactory: EthAddress;
  direction: PositionDirection;
  /** Main's asset: the token of Main's portal. */
  mainAsset: EthAddress;
  /** The ERC-4626 vault. Its shares are the token of the position portal. */
  vault: EthAddress;
  /** The secret hash of the deposit the escrow makes into the destination portal. */
  recipientCommitment: Hex;
  /**
   * The plain withdrawal executor of the source portal: Main's portal for a move in, the position portal for a move
   * out. It pays the escrow in the source portal's token, which is the token the escrow's run waits for.
   */
  withdrawalExecutor: WithdrawalExecutor;
}

export type PositionEscrowWithdrawal = EscrowWithdrawal<PositionEscrowArgs>;

/**
 * Builds the withdrawal to a counterfactual `PositionEscrow`, and the L1 operation that deploys it and runs its
 * direction. The tips and the operation's payout are in the funding asset: Main's asset for a move in, vault shares
 * for a move out.
 */
export function buildPositionEscrowWithdrawal(args: PositionEscrowWithdrawalArgs): PositionEscrowWithdrawal {
  const fundingAsset = positionEscrowFundingAsset(args.direction, args);
  return buildEscrowWithdrawal(
    ({ nonce, recoveryCommitment }) => {
      const escrowArgs: PositionEscrowArgs = {
        direction: args.direction,
        recipientCommitment: args.recipientCommitment,
        recoveryCommitment,
        relayerTip: args.relayerTip,
        nonce,
      };
      return {
        escrowArgs,
        encodedArgs: encodePositionEscrowArgs(escrowArgs),
        deployCalldata: encodePositionEscrowDeploy(escrowArgs),
      };
    },
    {
      args: { ...args, dai: fundingAsset, plainWithdrawalExecutor: args.withdrawalExecutor },
      factory: args.positionEscrowFactory,
    },
  );
}
