import type { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';

import { predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';
import {
  type EscrowWithdrawal,
  type EscrowWithdrawalArgs,
  buildEscrowWithdrawal,
} from '@oxide/oxide-client/withdraw_escrows/escrow_withdrawal.js';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import type { Hex, PublicClient } from 'viem';

import {
  type PackedUserOperation,
  type StakeEscrowArgs,
  encodeRunWithUserOp,
  encodeStakeEscrowArgs,
  encodeStakeEscrowDeploy,
  paidCallEscrowArgs,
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

export interface PaidCallEscrowArgs {
  stakeEscrowFactory: EthAddress;
  /** The staking account whose UserOp the escrow pays for. */
  receiver: EthAddress;
  /** Where the escrow deposits the DAI that is left after the tip. */
  recipientCommitment: Hex;
  recoveryAccount: EthAddress;
  relayerTip: bigint;
  nonce: Hex;
  recoverySalt: Fr;
}

/**
 * The paid-call escrow for `args`. Sign the UserOp that calls `confirmLeg(escrow)` against it, then give the UserOp
 * to `buildPaidCallOnWithdraw` with the same `nonce` and `recoverySalt`.
 */
export function paidCallEscrowFor(args: PaidCallEscrowArgs): { escrow: EthAddress; escrowArgs: StakeEscrowArgs } {
  const escrowArgs = paidCallEscrowArgs({
    receiver: args.receiver.toString(),
    recipientCommitment: args.recipientCommitment,
    recoveryCommitment: deriveRecoveryCommitment(args.recoverySalt, args.recoveryAccount).toString() as Hex,
    relayerTip: args.relayerTip,
    nonce: args.nonce,
  });
  const escrow = EthAddress.fromString(
    predictEscrowAddressLocally(args.stakeEscrowFactory.toString(), encodeStakeEscrowArgs(escrowArgs)),
  );
  return { escrow, escrowArgs };
}

export interface PaidCallOnWithdrawArgs
  extends EscrowWithdrawalArgs, Omit<PaidCallEscrowArgs, 'nonce' | 'recoverySalt'> {
  nonce: Hex;
  recoverySalt: Fr;
  /** The staking account's signed UserOp. It must call `confirmLeg` on the escrow that `paidCallEscrowFor` returns. */
  userOp: PackedUserOperation;
}

export type PaidCallOnWithdraw = EscrowWithdrawal<StakeEscrowArgs>;

/**
 * Builds the withdrawal to a counterfactual paid-call `StakeEscrow`, and the L1 operation that runs `userOp` and then
 * the escrow: the escrow pays the relayer's tip and deposits the rest of the DAI for `recipientCommitment`.
 */
export function buildPaidCallOnWithdraw(args: PaidCallOnWithdrawArgs): PaidCallOnWithdraw {
  if (args.receiver.isZero()) {
    throw new Error('receiver must not be the zero address');
  }
  return buildEscrowWithdrawal(
    ({ nonce, recoveryCommitment }) => {
      const escrowArgs = paidCallEscrowArgs({
        receiver: args.receiver.toString(),
        recipientCommitment: args.recipientCommitment,
        recoveryCommitment: recoveryCommitment as Hex,
        relayerTip: args.relayerTip,
        nonce,
      });
      return {
        escrowArgs,
        encodedArgs: encodeStakeEscrowArgs(escrowArgs),
        deployCalldata: encodeRunWithUserOp(args.userOp, escrowArgs),
      };
    },
    { args, factory: args.stakeEscrowFactory },
  );
}
