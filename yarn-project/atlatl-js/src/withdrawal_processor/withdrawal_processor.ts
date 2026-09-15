import { OutboxContract, RollupContract } from '@aztec/ethereum/contracts';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import type { L1SubmissionBatcher } from '../l1_submission_batcher.js';
import type { RelayerL1TxUtils } from '../relayer_l1_tx_utils.js';
import { BatchPublisher, type BatchPublisherOptions } from './batch_publisher.js';
import { BlockStreamClock } from './block_stream_clock.js';
import * as config from './config.js';
import { PortalJobBuilder } from './portal_job_builder.js';
import { ProfitableJobBatchSubmitter, ProfitableJobBatchSubmitterOptions } from './profitable_job_batch_submitter.js';
import { resolveResumeCursor } from './restart_recovery.js';
import { type TxSourceOptions as FullTxSourceOptions, TxSource } from './tx_source.js';
import { Binding, PortalConfig } from './types.js';
import { InMemoryWithdrawalJobStore, WithdrawalJobStore } from './withdrawal_job_store.js';

export type TxSourceOptions = Partial<
  Pick<FullTxSourceOptions, 'fromBlock' | 'skipFinalized' | 'log'> & { clock?: FullTxSourceOptions['clock'] }
>;
export type JobBatchSubmitterOptions = Partial<Pick<ProfitableJobBatchSubmitterOptions, 'intervalMs' | 'log'>>;

export interface WithdrawalProcessorCreateOptions {
  node: AztecNode;
  poolAddress: EthAddress;
  // OperationExecutor batches are submitted through, so the realized reward is checked against minPayout on-chain.
  operationExecutor: EthAddress;
  portals: PortalConfig[];
  priceOracle: ChainlinkPriceOracle;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  // Batch withdrawals even when the reward does not cover gas. One flag for the whole relayer, not per portal.
  allowUnprofitable: boolean;
  txSourceOptions?: TxSourceOptions;
  jobBatchSubmitterOptions?: JobBatchSubmitterOptions;
  // Times a job may be re-queued after a failed build or submission before it is dropped. Defaults to config.JOB__MAX_RETRIES.
  maxRetries?: number;
  // How long a Portal whose proven set did not change is left alone after a declined evaluation. Defaults to
  // config.BATCH_SUBMITTER__DEFERRAL_BACKOFF_MS.
  deferralBackoffMs?: number;
  // Persistent job store. Defaults to an in-memory store, whose jobs and cursor are lost on restart.
  store?: WithdrawalJobStore;
  onError?: (error: unknown) => void | Promise<void>;
  // Observability hook, invoked once per attempted batch after reconciliation (see BatchReconciliation).
  onBatchReconciled?: BatchPublisherOptions['onBatchReconciled'];
}

export interface WithdrawalProcessorOptions extends WithdrawalProcessorCreateOptions {
  pool: PoolContract;
  outbox: OutboxContract;
  binding: Binding;
}

export class WithdrawalProcessor {
  readonly txSource: TxSource;
  private readonly ownClock?: BlockStreamClock;
  readonly jobBuilder: PortalJobBuilder;
  readonly submitter: ProfitableJobBatchSubmitter;
  readonly publisher: BatchPublisher;
  private readonly log: Logger;
  private readonly userOnError?: (error: unknown) => void | Promise<void>;
  private stopped = false;

  constructor(options: WithdrawalProcessorOptions) {
    this.log = createLogger('atlatl:withdrawal-processor');
    this.userOnError = options.onError;

    this.ownClock = options.txSourceOptions?.clock
      ? undefined
      : new BlockStreamClock(config.TX_SOURCE__POLLING_INTERVAL_MS);
    this.txSource = new TxSource({
      skipFinalized: false,
      ...options.txSourceOptions,
      clock: options.txSourceOptions?.clock ?? this.ownClock!,
      node: options.node,
      binding: options.binding,
    });

    const store = options.store ?? new InMemoryWithdrawalJobStore();

    const maxRetries = options.maxRetries ?? config.JOB__MAX_RETRIES;
    const deferralBackoffMs = options.deferralBackoffMs ?? config.BATCH_SUBMITTER__DEFERRAL_BACKOFF_MS;

    this.publisher = new BatchPublisher({
      store,
      pool: options.pool,
      outbox: options.outbox,
      operationExecutor: options.operationExecutor,
      priceOracle: options.priceOracle,
      l1TxUtils: options.l1TxUtils,
      l1SubmissionBatcher: options.l1SubmissionBatcher,
      maxRetries,
      allowUnprofitable: options.allowUnprofitable,
      onError: options.onError,
      onBatchReconciled: options.onBatchReconciled,
    });

    this.submitter = new ProfitableJobBatchSubmitter({
      intervalMs: config.BATCH_SUBMITTER__POLLING_INTERVAL_MS,
      ...options.jobBatchSubmitterOptions,
      portals: options.portals,
      store,
      outbox: options.outbox,
      pool: options.pool,
      senderAddress: options.l1TxUtils.getSenderAddress(),
      priceOracle: options.priceOracle,
      // The max fee, not the network price: it is what the publisher's payout floor is denominated in.
      // TODO(benesjan): A send pinned by another flow on the shared RelayerL1TxUtils can hand back that flow's price.
      // The publisher re-quotes at its own price, so a stale read only costs a deferral.
      getEffectiveGasPriceWei: async () => (await options.l1TxUtils.getGasPrice()).maxFeePerGas,
      deferralBackoffMs,
      maxRetries,
      allowUnprofitable: options.allowUnprofitable,
      defaultBatchingPolicy: {
        minWithdrawalTip: config.BATCHING_POLICY__MIN_WITHDRAWAL_TIP,
        minWithdrawalProfit: config.BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT,
        minWithdrawalProfitMarginBps: config.BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT_MARGIN_BPS,
        minBatchProfit: config.BATCHING_POLICY__MIN_BATCH_PROFIT,
        minBatchProfitMarginBps: config.BATCHING_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS,
      },
      publisher: this.publisher,
      onError: options.onError,
    });

    this.jobBuilder = new PortalJobBuilder({
      binding: options.binding,
      node: options.node,
      portals: options.portals,
      store,
      retryIntervalMs: options.jobBatchSubmitterOptions?.intervalMs ?? config.BATCH_SUBMITTER__POLLING_INTERVAL_MS,
      maxRetries,
      onError: options.onError,
    });
  }

  static async create(options: WithdrawalProcessorCreateOptions): Promise<WithdrawalProcessor> {
    const l1Client = options.l1TxUtils.client;
    const pool = new PoolContract(l1Client, options.poolAddress);
    const outbox = new OutboxContract(l1Client, await pool.outbox());
    const rollup = new RollupContract(l1Client, await pool.rollup());
    const [rollupVersion, chainId, epochDuration] = await Promise.all([
      rollup.getVersion(),
      l1Client.getChainId(),
      rollup.getEpochDuration(),
    ]);
    const binding = {
      rollupVersion: new Fr(rollupVersion),
      chainId: new Fr(chainId),
      epochDuration,
    };

    const store = options.store ?? new InMemoryWithdrawalJobStore();
    const resumeCursor = await resolveResumeCursor(store, options.node);
    // Resume just past the canonical resume cursor. On a fresh store fall back to the configured start block, then
    // to genesis. NOT the proven tip: starting there silently skips any pending (proven-but-unprocessed) withdrawal
    // below it.
    const syncFromBlock = resumeCursor
      ? BlockNumber(resumeCursor.blockNumber + 1)
      : (options.txSourceOptions?.fromBlock ?? BlockNumber(1));
    if (resumeCursor) {
      const jobCount = (await options.store?.countJobs()) ?? 0;
      createLogger('atlatl:withdrawal-processor').info(
        `Resuming withdrawal discovery from block ${syncFromBlock} at checkpoint ${resumeCursor.checkpointNumber} ` +
          `with ${jobCount} stored jobs`,
      );
    }
    const txSourceOptions = {
      ...options.txSourceOptions,
      fromBlock: syncFromBlock,
    };

    return new WithdrawalProcessor({
      ...options,
      store,
      pool,
      outbox,
      binding,
      txSourceOptions,
    });
  }

  async start(): Promise<void> {
    if (this.stopped) {
      throw new Error('WithdrawalProcessor cannot be restarted after stop');
    }
    this.publisher.start();
    await this.submitter.start();
    this.jobBuilder.start();
    await this.txSource.start({
      onBlocksAdded: async () => {
        await this.jobBuilder.processDiscovered();
      },
      onObservedTxs: (cursor, txs) => this.jobBuilder.discoverJobs(cursor, txs),
      onBlocksProven: async range => {
        await this.jobBuilder.processProven(range);
      },
      onChainPruned: (agreedBlock, provenBlock) => this.jobBuilder.processPruned(agreedBlock, provenBlock),
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    try {
      await this.txSource.stop();
      await this.ownClock?.stop();
      await this.jobBuilder.stop();
      await this.submitter.stop();
      await this.publisher.stop();
    } catch (error) {
      this.log.error(`Error stopping withdrawal processor: ${error}`);
      await this.userOnError?.(error);
    }
  }
}
