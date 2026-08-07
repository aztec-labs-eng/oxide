import { OutboxContract, RollupContract } from '@aztec/ethereum/contracts';
import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { CachedUnitPriceOracle, type CachedUnitPriceOracleOptions } from '../price_oracle/cached_unit_price_oracle.js';
import { BatchPublisher } from './batch_publisher.js';
import * as config from './config.js';
import { PortalJobBuilder } from './portal_job_builder.js';
import { ProfitableJobManager, ProfitableJobManagerOptions } from './profitable_job_manager.js';
import { resolveResumeCursor } from './restart_recovery.js';
import { type TxSourceOptions as FullTxSourceOptions, TxSource } from './tx_source.js';
import { Binding, PortalConfig, PriceOracle, TransactionPolicy } from './types.js';
import { InMemoryWithdrawalJobStore, WithdrawalJobStore } from './withdrawal_job_store.js';

export type { CachedUnitPriceOracleOptions };
export type TxSourceOptions = Partial<
  Pick<FullTxSourceOptions, 'fromBlock' | 'skipFinalized' | 'pollingIntervalMS' | 'log'>
>;
export type ProfitManagerOptions = Partial<Pick<ProfitableJobManagerOptions, 'intervalMs' | 'log'>>;

export interface WithdrawalProcessorCreateOptions {
  node: AztecNode;
  poolAddress: EthAddress;
  // OperationExecutor batches are submitted through, so the realized reward is floor-checked on-chain.
  operationExecutor: EthAddress;
  portals: PortalConfig[];
  priceOracle: PriceOracle;
  priceOracleOptions?: Partial<CachedUnitPriceOracleOptions>;
  l1TxUtils: L1TxUtils;
  transactionPolicy?: Partial<TransactionPolicy>;
  // Batch withdrawals even when the reward does not cover gas. One flag for the whole relayer, not per portal.
  // Defaults to config.ALLOW_UNPROFITABLE.
  allowUnprofitable?: boolean;
  txSourceOptions?: TxSourceOptions;
  profitManagerOptions?: ProfitManagerOptions;
  // Times a job may be re-queued after a failed build or submission before it is dropped. Defaults to config.JOB__MAX_RETRIES.
  maxRetries?: number;
  // How long the profit manager holds an unprofitable set out of re-pricing. Defaults to config.PROFIT_MANAGER__DEFERRAL_BACKOFF_MS.
  deferralBackoffMs?: number;
  // Persistent job store. Defaults to an in-memory store, whose jobs and cursor are lost on restart.
  store?: WithdrawalJobStore;
  onError?: (error: unknown) => void | Promise<void>;
}

export interface WithdrawalProcessorOptions extends WithdrawalProcessorCreateOptions {
  pool: PoolContract;
  outbox: OutboxContract;
  binding: Binding;
  l1TxUtils: L1TxUtils;
}

export class WithdrawalProcessor {
  readonly txSource: TxSource;
  readonly jobBuilder: PortalJobBuilder;
  readonly manager: ProfitableJobManager;
  readonly publisher: BatchPublisher;
  private readonly log: Logger;
  private readonly userOnError?: (error: unknown) => void | Promise<void>;
  private stopped = false;

  constructor(options: WithdrawalProcessorOptions) {
    this.log = createLogger('atlatl:withdrawal-processor');
    this.userOnError = options.onError;

    this.txSource = new TxSource({
      pollingIntervalMS: config.TX_SOURCE__POLLING_INTERVAL_MS,
      skipFinalized: false,
      ...options.txSourceOptions,
      node: options.node,
      binding: options.binding,
    });

    const store = options.store ?? new InMemoryWithdrawalJobStore();

    const transactionPolicy = {
      maxBatchGas: config.TRANSACTION_POLICY__MAX_BATCH_GAS,
      ...options.transactionPolicy,
    };

    const maxRetries = options.maxRetries ?? config.JOB__MAX_RETRIES;
    const deferralBackoffMs = options.deferralBackoffMs ?? config.PROFIT_MANAGER__DEFERRAL_BACKOFF_MS;
    const allowUnprofitable = options.allowUnprofitable ?? config.ALLOW_UNPROFITABLE;

    const priceOracle = new CachedUnitPriceOracle(options.priceOracle, {
      gasCostTtlMs: config.PRICE_ORACLE__GAS_COST_TTL_MS,
      nativeTokenPriceTtlMs: config.PRICE_ORACLE__NATIVE_TOKEN_PRICE_TTL_MS,
      tokenPriceTtlMs: config.PRICE_ORACLE__TOKEN_PRICE_TTL_MS,
      ...options.priceOracleOptions,
    });

    this.publisher = new BatchPublisher({
      store,
      pool: options.pool,
      outbox: options.outbox,
      operationExecutor: options.operationExecutor,
      priceOracle,
      portals: options.portals,
      l1TxUtils: options.l1TxUtils,
      maxRetries,
      allowUnprofitable,
      onError: options.onError,
    });

    this.manager = new ProfitableJobManager({
      intervalMs: config.PROFIT_MANAGER__POLLING_INTERVAL_MS,
      ...options.profitManagerOptions,
      portals: options.portals,
      store,
      outbox: options.outbox,
      pool: options.pool,
      senderAddress: options.l1TxUtils.getSenderAddress(),
      transactionPolicy,
      priceOracle,
      deferralBackoffMs,
      maxRetries,
      allowUnprofitable,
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
      retryIntervalMs: options.profitManagerOptions?.intervalMs ?? config.PROFIT_MANAGER__POLLING_INTERVAL_MS,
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
    await this.manager.start();
    this.jobBuilder.start();
    await this.txSource.start({
      onBlocksAdded: async () => {
        await this.jobBuilder.processDiscovered();
      },
      onObservedTxs: (cursor, txs) => this.jobBuilder.discoverJobs(cursor, txs),
      onBlocksProven: async range => {
        await this.jobBuilder.processProven(range);
      },
      onChainPruned: agreedBlock => this.jobBuilder.processPruned(agreedBlock),
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    try {
      await this.txSource.stop();
      await this.jobBuilder.stop();
      await this.manager.stop();
      await this.publisher.stop();
    } catch (error) {
      this.log.error(`Error stopping withdrawal processor: ${error}`);
      await this.userOnError?.(error);
    }
  }
}
