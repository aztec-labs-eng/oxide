import { chunk } from '@aztec-labs/foundation/collection';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';

import { classifyL1Operation } from '@oxide/l1-contracts';
import { NATIVE_ETH } from '@oxide/l1-contracts/deposit_tokens.js';
import { MULTICALL3_ADDRESS } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type ContractFunctionParameters, type PublicClient, erc20Abi, multicall3Abi, parseAbi } from 'viem';

import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { PendingL1Operation, StateStore, WaitingBalanceOperation } from '../state/types.js';
import type { WithdrawalCompletion } from './withdrawal_completion.js';

export interface BalanceWatcherDeps {
  publicClient: PublicClient;
  store: StateStore;
  /** Age from `created_at` after which a waiting operation is dropped. */
  maxAgeMs: number;
  telemetry?: RelayerTelemetry;
  logger?: Logger;
}

/** Checks whether operations conditioned by incoming balance are ready and marks them as such if yes. */
export class BalanceWatcher {
  private readonly log: Logger;

  constructor(private readonly deps: BalanceWatcherDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-balance-watcher');
  }

  /** Reads every waiting balance. Returns how many operations this poll woke. */
  async runOnce(): Promise<number> {
    await this.#dropExpired();
    const waiting = await this.#waitingBalanceOperations();
    if (waiting.length === 0) {
      return 0;
    }
    const reads = await readRecipientBalances(this.deps.publicClient, waiting);
    const failedReads = reads.filter(read => read.balance === undefined).length;
    if (failedReads > 0) {
      this.log.warn('Balance reads failed; their operations keep waiting', {
        event: 'l1_operation_condition_read_failed',
        count: failedReads,
      });
    }
    let markedPending = 0;
    for (const [index, operation] of waiting.entries()) {
      const { balance, block } = reads[index];
      if (balance !== undefined && balance > 0n) {
        markedPending += await this.#markPending(operation, block);
      }
    }
    return markedPending;
  }

  async #dropExpired(): Promise<void> {
    const createdBefore = new Date(Date.now() - this.deps.maxAgeMs);
    const dropped = await this.deps.store.dropWaitingL1Operations(L1OperationConditionKind.Balance, createdBefore);
    if (dropped.length === 0) {
      return;
    }
    for (const operation of dropped) {
      this.deps.telemetry?.l1OperationOutcome('dropped', classifyL1Operation(operation));
    }
    this.log.warn('Waiting Balance operations dropped after exceeding the max age', {
      event: 'l1_operation_dropped',
      cause: 'waiting_max_age',
      count: dropped.length,
      createdBefore: createdBefore.toISOString(),
    });
  }

  async #waitingBalanceOperations(): Promise<WaitingBalanceOperation[]> {
    const waiting = await this.deps.store.listWaitingL1Operations(L1OperationConditionKind.Balance);
    return waiting.map(({ operationId, condition }) => ({
      operationId,
      token: condition.token,
      recipient: condition.recipient,
    }));
  }

  async #markPending(operation: WaitingBalanceOperation, block: bigint): Promise<number> {
    if (!(await this.deps.store.markL1OperationPending(operation.operationId))) {
      return 0;
    }
    this.log.info('L1 operation condition fired; queueing for execution', {
      event: 'l1_operation_ready',
      condition: 'balance',
      operationId: operation.operationId,
      token: operation.token.toString().toLowerCase(),
      recipient: operation.recipient.toString().toLowerCase(),
      l1Block: Number(block),
    });
    return 1;
  }
}

export interface OutboxWatcherDeps {
  completion: WithdrawalCompletion;
  store: StateStore;
  telemetry?: RelayerTelemetry;
  logger?: Logger;
}

/** Checks whether operations conditioned by their tx's message reaching the Outbox are ready, and marks them if yes. */
export class OutboxWatcher {
  private readonly log: Logger;

  constructor(private readonly deps: OutboxWatcherDeps) {
    this.log = deps.logger ?? createLogger('oxide-relayer:l1-operation-outbox-watcher');
  }

  /** Returns how many waiting operations this poll woke. */
  async runOnce(): Promise<number> {
    const waiting = await this.deps.store.listWaitingL1Operations(L1OperationConditionKind.MessageInOutbox);
    let markedPending = 0;
    for (const operation of waiting) {
      const outbox = await this.deps.completion.outboxStatus(operation);
      if (outbox.status === 'unrecoverable') {
        await this.#drop(operation, outbox.reason);
        continue;
      }
      if (outbox.status === 'waiting' || !(await this.deps.store.markL1OperationPending(operation.operationId))) {
        continue;
      }
      markedPending++;
      this.log.info('L1 operation condition fired; queueing for execution', {
        event: 'l1_operation_ready',
        condition: 'messageInOutbox',
        operationId: operation.operationId,
        l2TxHash: operation.l2TxHash,
      });
    }
    return markedPending;
  }

  async #drop(operation: PendingL1Operation, reason: string): Promise<void> {
    const { operationId, l2TxHash } = operation;
    if (!(await this.deps.store.setL1OperationStatus(operationId, 'dropped'))) {
      return;
    }
    this.deps.telemetry?.l1OperationOutcome('dropped', classifyL1Operation(operation));
    this.log.warn('Broadcast carries no completable finalization request; dropping the L1 operation', {
      event: 'l1_operation_dropped',
      cause: 'withdrawal_unrecoverable',
      reason,
      operationId,
      l2TxHash,
    });
  }
}

/** The most balance reads in one Multicall3 call, so each request stays small. */
export const BALANCE_READS_PER_CALL = 500;

/** Reads ERC20 and ETH balances with Multicall3. A failed read has no balance, so it does not block the others. */
export async function readRecipientBalances(
  client: Pick<PublicClient, 'multicall'>,
  holdings: RecipientBalance[],
): Promise<BalanceRead[]> {
  const reads = await Promise.all(
    chunk(holdings, BALANCE_READS_PER_CALL).map(holdingsInCall => readInOneCall(client, holdingsInCall)),
  );
  return reads.flat();
}

/** One Multicall3 call, which also reads the block number so each balance names its block. */
async function readInOneCall(
  client: Pick<PublicClient, 'multicall'>,
  holdings: RecipientBalance[],
): Promise<BalanceRead[]> {
  const [blockRead, ...balanceReads] = await client.multicall({
    contracts: [BLOCK_NUMBER_READ, ...holdings.map(balanceRead)],
    allowFailure: true,
    batchSize: 0,
    multicallAddress: MULTICALL3_ADDRESS,
  });
  if (blockRead.status === 'failure') {
    throw blockRead.error;
  }
  const block = blockRead.result as bigint;
  return balanceReads.map(read => ({
    balance: read.status === 'success' ? (read.result as bigint) : undefined,
    block,
  }));
}

const BLOCK_NUMBER_READ: ContractFunctionParameters = {
  address: MULTICALL3_ADDRESS,
  abi: parseAbi(['function getBlockNumber() view returns (uint256)']),
  functionName: 'getBlockNumber',
};

function balanceRead(holding: RecipientBalance): ContractFunctionParameters {
  const recipient = holding.recipient.toString();
  if (holding.token.equals(NATIVE_ETH)) {
    return { address: MULTICALL3_ADDRESS, abi: multicall3Abi, functionName: 'getEthBalance', args: [recipient] };
  }
  return { address: holding.token.toString(), abi: erc20Abi, functionName: 'balanceOf', args: [recipient] };
}

type RecipientBalance = Pick<WaitingBalanceOperation, 'token' | 'recipient'>;

/** A recipient's balance, and the block it was read at. A failed read has no balance. */
type BalanceRead = { balance: bigint | undefined; block: bigint };
