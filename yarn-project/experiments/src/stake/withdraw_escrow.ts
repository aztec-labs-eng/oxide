import type { EthAddress } from '@aztec/foundation/eth-address';

import {
  type EscrowWithdrawal,
  type EscrowWithdrawalArgs,
  buildEscrowWithdrawal,
} from '@oxide/oxide-client/withdraw_escrows/escrow_withdrawal.js';

import type { PublicClient } from 'viem';

import {
  type StakeEscrowArgs,
  encodeStakeEscrowArgs,
  encodeStakeEscrowDeploy,
  predictStakeEscrowAddress,
  stakeEscrowArgs,
} from './stake_escrow.js';

export interface StakeOnWithdrawArgs extends EscrowWithdrawalArgs {
  /** The factory under the `stakeEscrowFactory` key of the deployment manifest. */
  stakeEscrowFactory: EthAddress;
  /** The L1 account the vault mints shares to: the user's staking account. */
  receiver: EthAddress;
  /** The least vault shares the deposit must mint, else the escrow reverts and its DAI stays recoverable. */
  minShares: bigint;
}

export type StakeOnWithdraw = EscrowWithdrawal<StakeEscrowArgs>;

/**
 * Builds the withdrawal to a counterfactual `StakeEscrow`, and the L1 operation that deploys it, swaps the DAI to the
 * vault asset and deposits it into the vault for `receiver`.
 */
export function buildStakeOnWithdraw(args: StakeOnWithdrawArgs): StakeOnWithdraw {
  if (args.receiver.isZero()) {
    throw new Error('receiver must not be the zero address');
  }
  if (args.minShares < 0n) {
    throw new Error(`minShares (${args.minShares}) must not be negative`);
  }
  return buildEscrowWithdrawal(
    ({ nonce, recoveryCommitment }) => {
      const escrowArgs = stakeEscrowArgs({
        receiver: args.receiver.toString(),
        minShares: args.minShares,
        recoveryCommitment: recoveryCommitment as `0x${string}`,
        relayerTip: args.relayerTip,
        nonce,
      });
      return {
        escrowArgs,
        encodedArgs: encodeStakeEscrowArgs(escrowArgs),
        deployCalldata: encodeStakeEscrowDeploy(escrowArgs),
      };
    },
    { args, factory: args.stakeEscrowFactory },
  );
}

/**
 * Throws unless the factory of `stake` predicts `stake.escrow`. Call it before you send the L2 withdrawal: a factory
 * with another `Args` layout could never deploy the escrow, so the withdrawn DAI would be lost.
 */
export async function assertStakeEscrowDeployable(
  publicClient: Pick<PublicClient, 'readContract'>,
  stake: Pick<StakeOnWithdraw, 'escrow' | 'escrowArgs' | 'l1Operation'>,
): Promise<void> {
  const factory = stake.l1Operation.target;
  let predicted: string;
  try {
    predicted = await predictStakeEscrowAddress(publicClient, factory.toString(), stake.escrowArgs);
  } catch (err) {
    throw new Error(`the stake escrow factory ${factory} did not confirm the escrow ${stake.escrow}`, { cause: err });
  }
  if (predicted.toLowerCase() !== stake.escrow.toString().toLowerCase()) {
    throw new Error(`the stake escrow factory ${factory} predicts ${predicted}, not the escrow ${stake.escrow}`);
  }
}
