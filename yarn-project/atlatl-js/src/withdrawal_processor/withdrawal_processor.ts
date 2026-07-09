import { OutboxContract, RollupContract } from '@aztec/ethereum/contracts';
import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { CachedUnitPriceOracle, CachedUnitPriceOracleOptions } from '../price_oracle/cached_unit_price_oracle.js';
import { BatchPublisher } from './batch_publisher.js';
import * as config from './config.js';
import { PortalJobBuilder } from './portal_job_builder.js';
import { ProfitableJobManager, ProfitableJobManagerOptions } from './profitable_job_manager.js';
import { type TxSourceOptions as FullTxSourceOptions, TxSource } from './tx_source.js';
import { Binding, PoolGasModel, PortalConfig, PriceOracle, TransactionPolicy } from './types.js';
import { InMemoryWithdrawalJobStore } from './withdrawal_job_store.js';

export { CachedUnitPriceOracleOptions };
export type TxSourceOptions = Partial<Pick<FullTxSourceOptions, 'fromBlock' | 'pollingIntervalMS' | 'log'>>;
export type ProfitManagerOptions = Partial<Pick<ProfitableJobManagerOptions, 'intervalMs' | 'log'>>;

export interface WithdrawalProcessorCreateOptions {
  node: AztecNode;
  poolAddress: EthAddress;
  portals: PortalConfig[];
  priceOracle: PriceOracle;
  priceOracleOptions?: Partial<CachedUnitPriceOracleOptions>;
  l1TxUtils: L1TxUtils;
  transactionPolicy?: Partial<TransactionPolicy>;
  poolGasModel?: Partial<PoolGasModel>;
  txSourceOptions?: TxSourceOptions;
  profitManagerOptions?: ProfitManagerOptions;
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
      ...options.txSourceOptions,
      node: options.node,
      binding: options.binding,
    });

    const store = new InMemoryWithdrawalJobStore();

    const transactionPolicy = {
      allowSkip: config.TRANSACTION_POLICY__ALLOW_SKIP,
      maxBatchGas: config.TRANSACTION_POLICY__MAX_BATCH_GAS,
      ...options.transactionPolicy,
    };

    this.publisher = new BatchPublisher({
      store,
      pool: options.pool,
      portals: options.portals,
      allowSkip: transactionPolicy.allowSkip,
      l1TxUtils: options.l1TxUtils,
      defaultMinProcessorReward: config.BATCHING_POLICY__MIN_PROCESSOR_REWARD,
      onError: options.onError,
    });

    const priceOracle = new CachedUnitPriceOracle(options.priceOracle, {
      gasCostTtlMs: config.PRICE_ORACLE__GAS_COST_TTL_MS,
      nativeTokenPriceTtlMs: config.PRICE_ORACLE__NATIVE_TOKEN_PRICE_TTL_MS,
      tokenPriceTtlMs: config.PRICE_ORACLE__TOKEN_PRICE_TTL_MS,
      ...options.priceOracleOptions,
    });

    this.manager = new ProfitableJobManager({
      intervalMs: config.PROFIT_MANAGER__POLLING_INTERVAL_MS,
      ...options.profitManagerOptions,
      portals: options.portals,
      store,
      outbox: options.outbox,
      poolGasModel: {
        baseBatchGas: config.POOL_GAS_MODEL__BASE_BATCH_GAS,
        perWithdrawalGas: config.POOL_GAS_MODEL__PER_WITHDRAWAL_GAS,
        baseBatchGasAllowingSkip: config.POOL_GAS_MODEL__BASE_BATCH_GAS_ALLOWING_SKIP,
        perWithdrawalGasAllowingSkip: config.POOL_GAS_MODEL__PER_WITHDRAWAL_GAS_ALLOWING_SKIP,
        ...options.poolGasModel,
      },
      transactionPolicy,
      priceOracle,
      l1Client: options.l1TxUtils.client,
      defaultBatchingPolicy: {
        minProcessorReward: config.BATCHING_POLICY__MIN_PROCESSOR_REWARD,
        minWithdrawalProfit: config.BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT,
        minWithdrawalProfitMarginBps: config.BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT_MARGIN_BPS,
        minBatchProfit: config.BATCHING_POLICY__MIN_BATCH_PROFIT,
        minBatchProfitMarginBps: config.BATCHING_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS,
        allowUnprofitable: config.BATCHING_POLICY__ALLOW_UNPROFITABLE,
      },
      onProfitableBatch: batch => {
        this.publisher.addBatch(batch);
      },
      onError: options.onError,
    });

    this.jobBuilder = new PortalJobBuilder({
      binding: options.binding,
      node: options.node,
      portals: options.portals,
      store,
      onError: error => void this.shutdownOnError(error),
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

    const syncFromBlock = options.txSourceOptions?.fromBlock ?? (await options.node.getBlockNumber('proven'));
    const txSourceOptions = {
      ...options.txSourceOptions,
      fromBlock: syncFromBlock,
    };

    return new WithdrawalProcessor({
      ...options,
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
    await this.txSource.start({
      onBlocksAdded: async () => {
        await this.jobBuilder.processDiscovered();
      },
      onObservedTxs: (blockNumber, txs) => this.jobBuilder.discoverJobs(blockNumber, txs),
      onBlocksProven: async range => {
        await this.jobBuilder.processProven(range);
      },
      onChainPruned: async blockNumber => {
        await this.jobBuilder.processPruned(blockNumber);
      },
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    try {
      await this.txSource.stop();
      this.jobBuilder.stop();
      await this.manager.stop();
      await this.publisher.stop();
    } catch (error) {
      this.log.error(`Error stopping withdrawal processor: ${error}`);
      await this.userOnError?.(error);
    }
  }

  private async shutdownOnError(error: unknown): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.log.error(`Shutting down withdrawal processor after an unrecoverable error: ${error}`);
    await this.stop();
    await this.userOnError?.(error);
  }
}
