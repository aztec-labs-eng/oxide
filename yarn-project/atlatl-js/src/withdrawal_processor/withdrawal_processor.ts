import { OutboxContract, RollupContract } from '@aztec/ethereum/contracts';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import type { L1SubmissionBatcher } from '../l1_submission_batcher.js';
import type { RelayerL1TxUtils } from '../relayer_l1_tx_utils.js';
import * as config from './config.js';
import { PortalJobBuilder } from './portal_job_builder.js';
import { ProfitableJobSubmitter, ProfitableJobSubmitterOptions } from './profitable_job_submitter.js';
import { resolveResumeCursor } from './restart_recovery.js';
import { type TxSourceOptions as FullTxSourceOptions, TxSource } from './tx_source.js';
import { Binding, PortalConfig } from './types.js';
import { InMemoryWithdrawalJobStore, WithdrawalJobStore } from './withdrawal_job_store.js';
import { WithdrawalPublisher, type WithdrawalPublisherOptions } from './withdrawal_publisher.js';

export type TxSourceOptions = Partial<
  Pick<FullTxSourceOptions, 'fromBlock' | 'skipFinalized' | 'pollingIntervalMS' | 'log'>
>;
export type JobSubmitterOptions = Partial<Pick<ProfitableJobSubmitterOptions, 'intervalMs' | 'log'>>;

export interface WithdrawalProcessorCreateOptions {
  node: AztecNode;
  // OperationExecutor checks each exit's realized reward against minPayout.
  operationExecutor: EthAddress;
  portals: PortalConfig[];
  priceOracle: ChainlinkPriceOracle;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  // Submit withdrawals even when the reward does not cover gas.
  allowUnprofitable: boolean;
  txSourceOptions?: TxSourceOptions;
  jobSubmitterOptions?: JobSubmitterOptions;
  // Times a job may be re-queued after a failed build or submission before it is dropped. Defaults to config.JOB__MAX_RETRIES.
  maxRetries?: number;
  // How long an unchanged proven set waits before another price check.
  deferralBackoffMs?: number;
  // Persistent job store. Defaults to an in-memory store, whose jobs and cursor are lost on restart.
  store?: WithdrawalJobStore;
  onError?: (error: unknown) => void | Promise<void>;
  // Observability hook, invoked once per attempted exit.
  onJobReconciled?: WithdrawalPublisherOptions['onJobReconciled'];
}

export interface WithdrawalProcessorOptions extends WithdrawalProcessorCreateOptions {
  outbox: OutboxContract;
  binding: Binding;
}

export class WithdrawalProcessor {
  readonly txSource: TxSource;
  readonly jobBuilder: PortalJobBuilder;
  readonly submitter: ProfitableJobSubmitter;
  readonly publisher: WithdrawalPublisher;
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

    const maxRetries = options.maxRetries ?? config.JOB__MAX_RETRIES;
    const deferralBackoffMs = options.deferralBackoffMs ?? config.JOB_SUBMITTER__DEFERRAL_BACKOFF_MS;

    this.publisher = new WithdrawalPublisher({
      store,
      portals: options.portals,
      defaultWithdrawalPolicy: {
        minWithdrawalTip: config.WITHDRAWAL_POLICY__MIN_TIP,
        minWithdrawalProfit: config.WITHDRAWAL_POLICY__MIN_PROFIT,
        minWithdrawalProfitMarginBps: config.WITHDRAWAL_POLICY__MIN_PROFIT_MARGIN_BPS,
      },
      outbox: options.outbox,
      operationExecutor: options.operationExecutor,
      priceOracle: options.priceOracle,
      l1TxUtils: options.l1TxUtils,
      l1SubmissionBatcher: options.l1SubmissionBatcher,
      maxRetries,
      allowUnprofitable: options.allowUnprofitable,
      onError: options.onError,
      onJobReconciled: options.onJobReconciled,
    });

    this.submitter = new ProfitableJobSubmitter({
      intervalMs: config.JOB_SUBMITTER__POLLING_INTERVAL_MS,
      ...options.jobSubmitterOptions,
      portals: options.portals,
      store,
      outbox: options.outbox,
      operationExecutor: options.operationExecutor,
      client: options.l1TxUtils.client,
      senderAddress: options.l1TxUtils.getSenderAddress(),
      priceOracle: options.priceOracle,
      // The max fee, not the network price: it is what the publisher's payout floor is denominated in.
      // TODO(benesjan): A send pinned by another flow on the shared RelayerL1TxUtils can hand back that flow's price.
      // The publisher re-quotes at its own price, so a stale read only costs a deferral.
      getEffectiveGasPriceWei: async () => (await options.l1TxUtils.getGasPrice()).maxFeePerGas,
      deferralBackoffMs,
      maxRetries,
      allowUnprofitable: options.allowUnprofitable,
      defaultWithdrawalPolicy: {
        minWithdrawalTip: config.WITHDRAWAL_POLICY__MIN_TIP,
        minWithdrawalProfit: config.WITHDRAWAL_POLICY__MIN_PROFIT,
        minWithdrawalProfitMarginBps: config.WITHDRAWAL_POLICY__MIN_PROFIT_MARGIN_BPS,
      },
      publisher: this.publisher,
      onError: options.onError,
    });

    this.jobBuilder = new PortalJobBuilder({
      binding: options.binding,
      node: options.node,
      portals: options.portals,
      store,
      retryIntervalMs: options.jobSubmitterOptions?.intervalMs ?? config.JOB_SUBMITTER__POLLING_INTERVAL_MS,
      maxRetries,
      onError: options.onError,
    });
  }

  static async create(options: WithdrawalProcessorCreateOptions): Promise<WithdrawalProcessor> {
    const l1Client = options.l1TxUtils.client;
    const portal = new OxidePortalContract(l1Client, options.portals[0].context.l1Portal);
    const outbox = new OutboxContract(l1Client, await portal.getOutbox());
    const rollup = new RollupContract(l1Client, await portal.getRollup());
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
      await this.submitter.stop();
      await this.publisher.stop();
    } catch (error) {
      this.log.error(`Error stopping withdrawal processor: ${error}`);
      await this.userOnError?.(error);
    }
  }
}
