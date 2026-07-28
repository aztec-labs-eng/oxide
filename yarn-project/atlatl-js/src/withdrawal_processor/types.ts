import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { L2ToL1MembershipWitness } from '@aztec/stdlib/messaging';

import type { RewardFloors } from '@oxide/l1-contracts/pool.js';

import type { Hex } from 'viem';

import { SubsidyModel } from '../subsidy_model.js';
import { ObservedTx, PortalContext, TxRef } from '../types.js';

export type { PriceOracle } from '../price_oracle/index.js';
export type { SubsidyModel } from '../subsidy_model.js';
export type { Binding, ObservedTx, PortalContext, TxRef } from '../types.js';
export type { RewardFloors };
export { omitUndefined, portalId } from '../types.js';

export interface DecodedMessage {
  content: Fr;
  operationSelector: Hex;
  l1Recipient: EthAddress;
  processorTip: bigint;
  proverTip: bigint;
  policyData: Hex;
  // There may be more than one withdrawal for a portal in a transaction.
  // This is the index of the withdrawal in the array of qualifying withdrawals.
  withdrawalIndex: number;
}

export type BuildProcessDataResult =
  | {
      status: 'success';
      processData: Hex;
      // Reward-context fields the finalised operation carries when they differ from the values captured at
      // discovery. Merged onto the proven job so the submitted reward context matches what the portal
      // returns on-chain. (e.g., a frozen-withdrawal refund resolved only at build time reports the refund
      // operation selector and attributes the reward to the freeze checkpoint.)
      operationSelector?: Hex;
      rewardCheckpointNumber?: CheckpointNumber;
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
  buildProcessData(
    tx: TxRef,
    message: DiscoveredMessage,
    portal: PortalContext,
  ): BuildProcessDataResult | Promise<BuildProcessDataResult>;
}

export interface BatchingPolicy {
  // Minimum per-withdrawal tip, denominated in the portal token. Default to config.BATCHING_POLICY__MIN_WITHDRAWAL_TIP.
  minWithdrawalTip: bigint;
  // Minimum per-withdrawal processor reward (tip + per-op subsidy), denominated in the portal token. Default to
  // config.BATCHING_POLICY__MIN_WITHDRAWAL_REWARD.
  minWithdrawalReward: bigint;
  // Minimum reward for the batch, denominated in the portal token. Default to config.BATCHING_POLICY__MIN_BATCH_REWARD.
  minBatchReward: bigint;
  // Minimum per-withdrawal profit, in the oracle's common quote currency. A withdrawal below this is excluded.
  // Default to config.BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT.
  minWithdrawalProfit: bigint;
  // Minimum per-withdrawal profit margin in basis points, measured against reward value.
  // Default to config.BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT_MARGIN_BPS.
  minWithdrawalProfitMarginBps: bigint;
  // Minimum batch profit in the oracle's common quote currency. Default to config.BATCHING_POLICY__MIN_BATCH_PROFIT.
  minBatchProfit: bigint;
  // Minimum batch profit margin in basis points, measured against reward value. Default to config.BATCHING_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS.
  minBatchProfitMarginBps: bigint;
  // Batch withdrawals even when the reward does not cover gas.
  // Default to config.BATCHING_POLICY__ALLOW_UNPROFITABLE.
  allowUnprofitable: boolean;
  // Maximum number of withdrawals a batch may contain. Omit for no item cap — only the tx gas cap and profitability
  // bound the batch.
  maxItemsPerBatch?: number;
}

export interface TransactionPolicy {
  // Whether to allow skipping failed withdrawals. Default to config.TRANSACTION_POLICY__ALLOW_SKIP.
  allowSkip: boolean;
  // The maximum gas that can be used for a batch. Default to config.TRANSACTION_POLICY__MAX_BATCH_GAS.
  maxBatchGas: bigint;
}

export interface PortalConfig {
  context: PortalContext;
  adaptor: PortalAdaptor;
  subsidyModel: SubsidyModel;
  policy?: Partial<BatchingPolicy>;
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
  // Reward-attribution checkpoint override from `buildProcessData`; falls back to `tx.checkpointNumber`.
  rewardCheckpointNumber?: CheckpointNumber;
};

interface WithdrawalJobBase {
  id: string;
  portal: PortalContext;
  tx: TxRef;
  updatedAt: number;
  retries: number;
  // In-memory backoff marker.
  deferredUntil?: number;
}

export type WithdrawalJob =
  | (WithdrawalJobBase & { status: 'discovered'; message: DiscoveredMessage })
  | (WithdrawalJobBase & { status: 'proven'; message: BuiltMessage; processData: Hex })
  | (WithdrawalJobBase & { status: 'candidate'; message: BuiltMessage; processData: Hex })
  | (WithdrawalJobBase & { status: 'retrying'; message: BuiltMessage; processData: Hex })
  // Parked by operator policy (tip below the configured minimum). Terminal for this process. A restart re-screens them.
  | (WithdrawalJobBase & { status: 'unqualified'; message: BuiltMessage; processData: Hex })
  | (WithdrawalJobBase & {
      status: 'failed';
      message: DiscoveredMessage;
      failureReason?: string;
    });

export type ProvenWithdrawalJob = Extract<WithdrawalJob, { status: 'proven' }>;
export type CandidateWithdrawalJob = Extract<WithdrawalJob, { status: 'candidate' }>;
export type RetryingWithdrawalJob = Extract<WithdrawalJob, { status: 'retrying' }>;
export type FailedWithdrawalJob = Extract<WithdrawalJob, { status: 'failed' }>;
