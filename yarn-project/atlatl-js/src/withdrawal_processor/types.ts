import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { L2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import { TxEffect, TxHash } from '@aztec/stdlib/tx';

import type { Hex } from 'viem';

export interface Binding {
  rollupVersion: Fr;
  chainId: Fr;
  epochDuration: number;
}

export interface ObservedTx {
  epochNumber: EpochNumber;
  checkpointNumber: CheckpointNumber;
  blockNumber: BlockNumber;
  txIndexInBlock: number;
  txEffect: TxEffect;
}

export interface PriceOracle {
  // Returns the native-token amount needed to pay for the given gas units.
  getGasCost(gas: bigint): Promise<bigint>;
  // Converts a native-token amount into the oracle's common quote currency.
  getNativeTokenPrice(value: bigint): Promise<bigint>;
  // Converts a token amount into the oracle's common quote currency.
  getTokenPrice(token: EthAddress, value: bigint): Promise<bigint>;
}

export interface PortalContext {
  l1Portal: EthAddress;
  l2Portal: AztecAddress;
  token: EthAddress;
  subsidyManager: EthAddress;
}

export interface DecodedMessage {
  content: Fr;
  operationSelector: Hex;
  processorTip: bigint;
  proverTip: bigint;
  // There may be more than one withdrawal message in a transaction.
  // This is the index of the message in the array of qualifying messages.
  messageIndex: number;
}

export type BuildProcessDataResult =
  | {
      status: 'success';
      processData: Hex;
      // Estimated gas for the Portal's `processWithdrawal` call for this operation, including its
      // `processData` calldata.
      operationGas: bigint;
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
  decodeMessages(tx: ObservedTx, portal: PortalContext): DecodedMessage[] | Promise<DecodedMessage[]>;
  buildProcessData(
    tx: TxRef,
    messageIndex: number,
    portal: PortalContext,
  ): BuildProcessDataResult | Promise<BuildProcessDataResult>;
}

export interface PoolGasModel {
  // Fixed pool tx overhead per batch. Default to config.POOL_GAS_MODEL__BASE_BATCH_GAS.
  baseBatchGas: bigint;
  // Fixed pool loop/accounting/context-check overhead per withdrawal. Default to config.POOL_GAS_MODEL__PER_WITHDRAWAL_GAS.
  perWithdrawalGas: bigint;
  // Fixed pool tx overhead per batch when allowing skip. Default to config.POOL_GAS_MODEL__BASE_BATCH_GAS_ALLOWING_SKIP.
  baseBatchGasAllowingSkip: bigint;
  // Fixed pool loop/accounting/context-check overhead per withdrawal when allowing skip. Default to config.POOL_GAS_MODEL__PER_WITHDRAWAL_GAS_ALLOWING_SKIP.
  perWithdrawalGasAllowingSkip: bigint;
}

export interface PortalGasModel {
  // Gas cost of Portal.releaseFunds(...) call per batch.
  releaseFundsGas: bigint;
  // Gas cost of SubsidyManager.withdrawalSubsidy(...) call per withdrawal.
  subsidyGas: bigint;
  // Gas cost of SubsidyManager.releaseFunds(...) call per batch.
  subsideReleaseFundsGas: bigint;
}

export interface BatchingPolicy {
  // Minimum batch profit in the oracle's common quote currency. Default to config.BATCHING_POLICY__MIN_BATCH_PROFIT.
  minBatchProfit: bigint;
  // Minimum profit margin in basis points, measured against reward value. Default to config.BATCHING_POLICY__MIN_PROFIT_MARGIN_BPS.
  minProfitMarginBps: bigint;
  // Minimum per-withdrawal processor reward, denominated in the portal token. Default to config.BATCHING_POLICY__MIN_PROCESSOR_REWARD.
  minProcessorReward: bigint;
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
  gasModel: PortalGasModel;
  policy?: Partial<BatchingPolicy>;
}

export function portalId(portal: EthAddress): string {
  return portal.toString().toLowerCase();
}

export type JobStatus = 'discovered' | 'proven' | 'candidate';

export interface TxRef {
  epochNumber: EpochNumber;
  checkpointNumber: CheckpointNumber;
  blockNumber: BlockNumber;
  txHash: TxHash;
}

export type WithdrawalJob =
  | {
      status: 'discovered';
      id: string;
      portal: PortalContext;
      tx: TxRef;
      message: DecodedMessage & { messageHash: Fr };
      updatedAt: number;
    }
  | {
      status: 'proven';
      id: string;
      portal: PortalContext;
      tx: TxRef;
      message: DecodedMessage & {
        messageHash: Fr;
        leafId: bigint;
        membershipWitness: L2ToL1MembershipWitness;
      };
      processData: Hex;
      operationGas: bigint;
      updatedAt: number;
    }
  | {
      status: 'candidate';
      id: string;
      portal: PortalContext;
      tx: TxRef;
      message: DecodedMessage & {
        messageHash: Fr;
        leafId: bigint;
        membershipWitness: L2ToL1MembershipWitness;
      };
      processData: Hex;
      operationGas: bigint;
      updatedAt: number;
    };

export type ProvenWithdrawalJob = Extract<WithdrawalJob, { status: 'proven' }>;
export type CandidateWithdrawalJob = Extract<WithdrawalJob, { status: 'candidate' }>;
