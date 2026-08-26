import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { L2ToL1MembershipWitness } from '@aztec/stdlib/messaging';

import type { WithdrawArgs } from '@oxide/l1-contracts/deposit_router.js';

import type { Hex } from 'viem';

import { ObservedTx, PortalContext, TxRef } from '../types.js';

export type { Binding, ObservedTx, PortalContext, TxRef } from '../types.js';
export { omitUndefined, portalId } from '../types.js';

export interface DecodedMessage {
  content: Fr;
  l1Recipient: EthAddress;
  processorTip: bigint;
  proverTip: bigint;
  // There may be more than one withdrawal for a portal in a transaction.
  // This is the index of the withdrawal in the array of qualifying withdrawals.
  withdrawalIndex: number;
}

export type BuildProcessArgsResult =
  | {
      status: 'success';
      processArgs: WithdrawArgs;
    }
  | {
      status: 'error';
      reason?: string;
    }
  | {
      status: 'retry';
      reason?: string;
    };

export interface PortalAdaptor {
  decodeMessages(tx: ObservedTx, portal: PortalContext): DecodedMessage[];
  buildProcessArgs(
    tx: TxRef,
    message: DiscoveredMessage,
    portal: PortalContext,
  ): BuildProcessArgsResult | Promise<BuildProcessArgsResult>;
}

export interface WithdrawalPolicy {
  // Minimum per-withdrawal tip, denominated in the portal token. Default to config.WITHDRAWAL_POLICY__MIN_TIP.
  minWithdrawalTip: bigint;
  // Minimum per-withdrawal profit, in the oracle's common quote currency. A withdrawal below this is excluded.
  // Default to config.WITHDRAWAL_POLICY__MIN_PROFIT.
  minWithdrawalProfit: bigint;
  // Minimum per-withdrawal profit margin in basis points, measured against reward value.
  // Default to config.WITHDRAWAL_POLICY__MIN_PROFIT_MARGIN_BPS.
  minWithdrawalProfitMarginBps: bigint;
}

export interface PortalConfig {
  context: PortalContext;
  adaptor: PortalAdaptor;
  policy?: Partial<WithdrawalPolicy>;
}

export type JobStatus = 'discovered' | 'proven' | 'candidate' | 'retrying' | 'unqualified' | 'failed';

/** Discovery progress marker: the last block of a checkpoint whose withdrawals have all been persisted. */
export interface DiscoveryCursor {
  checkpointNumber: CheckpointNumber;
  // Last block of the checkpoint; discovery resumes from the next block.
  blockNumber: BlockNumber;
  // That block's hash, for restart re-org validation.
  blockHash: string;
}

/** A decoded message paired with its hash and its index in the tx's L2-to-L1 messages, validated at discovery. */
export type DiscoveredMessage = DecodedMessage & {
  messageHash: Fr;
  messageIndexInTx: number;
};

/** A discovered message enriched with the inclusion proof and build-time results a built job carries. */
export type BuiltMessage = DiscoveredMessage & {
  leafId: bigint;
  membershipWitness: L2ToL1MembershipWitness;
};

interface WithdrawalJobBase {
  id: string;
  portal: PortalContext;
  tx: TxRef;
  updatedAt: number;
  retries: number;
}

// TODO(benesjan): This type looks bizzare. Why have this union and not just one type with an enum for status and some
// optional fields? This is type system torture.
export type WithdrawalJob =
  | (WithdrawalJobBase & { status: 'discovered'; message: DiscoveredMessage })
  | (WithdrawalJobBase & { status: 'proven'; message: BuiltMessage; processArgs: WithdrawArgs })
  | (WithdrawalJobBase & { status: 'candidate'; message: BuiltMessage; processArgs: WithdrawArgs })
  | (WithdrawalJobBase & { status: 'retrying'; message: BuiltMessage; processArgs: WithdrawArgs })
  // Parked by operator policy (tip below the configured minimum). Terminal for this process. A restart re-screens them.
  | (WithdrawalJobBase & { status: 'unqualified'; message: BuiltMessage; processArgs: WithdrawArgs })
  | (WithdrawalJobBase & {
      status: 'failed';
      message: DiscoveredMessage;
      failureReason?: string;
    });

export type ProvenWithdrawalJob = Extract<WithdrawalJob, { status: 'proven' }>;
export type CandidateWithdrawalJob = Extract<WithdrawalJob, { status: 'candidate' }>;
export type RetryingWithdrawalJob = Extract<WithdrawalJob, { status: 'retrying' }>;
export type FailedWithdrawalJob = Extract<WithdrawalJob, { status: 'failed' }>;
