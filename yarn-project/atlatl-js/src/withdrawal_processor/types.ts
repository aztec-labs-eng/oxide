import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { L2ToL1MembershipWitness } from '@aztec/stdlib/messaging';

import type { Hex } from 'viem';

import { SubsidyModel } from '../subsidy_model.js';
import { ObservedTx, PortalContext, TxRef } from '../types.js';

export type { PriceOracle } from '../price_oracle/index.js';
export type { SubsidyModel } from '../subsidy_model.js';
export type { Binding, ObservedTx, PortalContext, TxRef } from '../types.js';
export { portalId } from '../types.js';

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

/** Thresholds a batch must clear. Unset fields fall back to the `BATCHING_POLICY__*` config defaults. */
export interface BatchingPolicy {
  // Minimum per-withdrawal processor reward, denominated in the portal token.
  minWithdrawalReward: bigint;
  // Minimum reward for the batch, denominated in the portal token.
  minBatchReward: bigint;
  // Minimum per-withdrawal profit, in the oracle's common quote currency. A withdrawal below this is excluded.
  minWithdrawalProfit: bigint;
  // Minimum per-withdrawal profit margin in basis points, measured against reward value.
  minWithdrawalProfitMarginBps: bigint;
  // Minimum batch profit in the oracle's common quote currency.
  minBatchProfit: bigint;
  // Minimum batch profit margin in basis points, measured against reward value.
  minBatchProfitMarginBps: bigint;
  // Batch withdrawals even when the reward does not cover gas.
  allowUnprofitable: boolean;
  // Maximum number of withdrawals a batch may contain. Omit for no item cap — only the tx gas cap and profitability
  // bound the batch.
  maxItemsPerBatch?: number;
}

/** Unset fields fall back to the `TRANSACTION_POLICY__*` config defaults. */
export interface TransactionPolicy {
  // Whether to allow skipping failed withdrawals.
  allowSkip: boolean;
  // The maximum gas that can be used for a batch.
  maxBatchGas: bigint;
}

export interface PortalConfig {
  context: PortalContext;
  adaptor: PortalAdaptor;
  subsidyModel: SubsidyModel;
  policy?: Partial<BatchingPolicy>;
}

export type JobStatus = 'discovered' | 'proven' | 'candidate' | 'retrying' | 'failed';

/** Discovery progress marker: the last block of a checkpoint whose withdrawals have all been persisted. */
export interface DiscoveryCursor {
  checkpointNumber: CheckpointNumber;
  // Discovery resumes from the next block.
  blockNumber: BlockNumber;
  // That block's hash, for restart re-org validation.
  blockHash: string;
}

/** Validated at discovery: `messageHash` is the tx's L2-to-L1 message at `messageIndexInTx`. */
export type DiscoveredMessage = DecodedMessage & {
  messageHash: Fr;
  messageIndexInTx: number;
};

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

export type WithdrawalJob =
  | (WithdrawalJobBase & { status: 'discovered'; message: DiscoveredMessage })
  | (WithdrawalJobBase & { status: 'proven'; message: BuiltMessage; processData: Hex })
  | (WithdrawalJobBase & { status: 'candidate'; message: BuiltMessage; processData: Hex })
  | (WithdrawalJobBase & { status: 'retrying'; message: BuiltMessage; processData: Hex })
  | (WithdrawalJobBase & {
      status: 'failed';
      message: DiscoveredMessage;
      failureReason?: string;
    });

export type ProvenWithdrawalJob = Extract<WithdrawalJob, { status: 'proven' }>;
export type CandidateWithdrawalJob = Extract<WithdrawalJob, { status: 'candidate' }>;
export type RetryingWithdrawalJob = Extract<WithdrawalJob, { status: 'retrying' }>;
export type FailedWithdrawalJob = Extract<WithdrawalJob, { status: 'failed' }>;
