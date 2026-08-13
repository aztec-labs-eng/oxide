import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { IL1TxStore } from '@aztec/ethereum/l1-tx-utils';
import { type Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';

import type { L1OperationsSubmissionConfig } from '../cli/config.js';
import { l2NetworkName } from '../deposits/l1_utils.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { StateStore } from '../state/types.js';
import { L1OperationSyncer } from './l1_operation_syncer.js';
import { L1OperationSubmitter } from './submitter.js';

export const DEFAULT_L1_OPERATIONS_POLL_INTERVAL_MS = 10_000;

export interface L1OperationRelayerConfig {
  node: AztecNode;
  store: StateStore;
  sipaBroadcaster: AztecAddress;
  rollupVersion: bigint;
  /**
   * Submission policy; `l1TxUtils`, `l1TxStore`, and `priceOracle` are required alongside it. Undefined runs
   * sync-only: operations are still discovered and persisted (the payload window is short-lived) but never executed.
   */
  l1OperationsSubmission?: L1OperationsSubmissionConfig;
  l1TxUtils?: QueuedL1TxUtils;
  l1TxStore?: IL1TxStore;
  priceOracle?: PriceOracle;
  allowUnprofitable: boolean;
  /** Optional ceiling on `maxFeePerGas` (wei); operations above it are deferred. */
  maxFeePerGas?: bigint;
  telemetry?: RelayerTelemetry;
  pollIntervalMs?: number;
  logger?: Logger;
}

/**
 * Syncs broadcast L1 operations from L2 public logs and executes the profitable ones through the OperationExecutor.
 */
export class L1OperationRelayer {
  private readonly runningPromise: RunningPromise;

  private constructor(
    private readonly syncer: L1OperationSyncer,
    /** Undefined runs sync-only: operations are discovered but never executed. */
    private readonly submitter: L1OperationSubmitter | undefined,
    private readonly telemetry: RelayerTelemetry | undefined,
    private readonly log: Logger,
    pollIntervalMs: number,
  ) {
    this.runningPromise = new RunningPromise(() => this.runOnce(), this.log, pollIntervalMs);
    this.telemetry?.watcherStarted('l1_operation_broadcaster');
  }

  static create(config: L1OperationRelayerConfig): L1OperationRelayer {
    const log = config.logger ?? createLogger('oxide-relayer:l1-operation-relayer');

    const syncer = new L1OperationSyncer({
      node: config.node,
      store: config.store,
      sipaBroadcaster: config.sipaBroadcaster,
      networkName: l2NetworkName(config.rollupVersion),
      logger: log.createChild('l1-operation-syncer'),
    });

    let submitter: L1OperationSubmitter | undefined;
    if (config.l1OperationsSubmission) {
      if (!config.l1TxUtils || !config.l1TxStore || !config.priceOracle || !config.l1OperationsSubmission.executor) {
        throw new Error('L1 operation submission requires l1TxUtils, l1TxStore, a priceOracle, and an executor');
      }
      submitter = new L1OperationSubmitter({
        executor: config.l1OperationsSubmission.executor,
        l1TxUtils: config.l1TxUtils,
        l1TxStore: config.l1TxStore,
        store: config.store,
        priceOracle: config.priceOracle,
        allowUnprofitable: config.allowUnprofitable,
        maxFeePerGas: config.maxFeePerGas,
        config: config.l1OperationsSubmission,
        telemetry: config.telemetry,
        logger: log.createChild('l1-operation-submitter'),
      });
    }

    const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_L1_OPERATIONS_POLL_INTERVAL_MS;
    return new L1OperationRelayer(syncer, submitter, config.telemetry, log, pollIntervalMs);
  }

  public start(): void {
    if (!this.runningPromise.isRunning()) {
      this.log.info(`Starting L1 operation relayer${this.submitter ? '' : ' (read-only)'}`);
      this.runningPromise.start();
    }
  }

  public async stop(): Promise<void> {
    if (this.runningPromise.isRunning()) {
      this.log.verbose(`Stopping L1 operation relayer`);
      await this.runningPromise.stop();
      this.log.info(`Stopped L1 operation relayer`);
    }
  }

  public isRunning(): boolean {
    return this.runningPromise.isRunning();
  }

  /** Run one full poll cycle. Exposed for deterministic e2e tests and operator smoke checks. */
  public async runOnce(): Promise<void> {
    const discovered = await this.syncer.runOnce();
    this.telemetry?.watcherPolled('l1_operation_broadcaster');
    const summary = await this.submitter?.runOnce();
    const activity =
      discovered > 0 ||
      (summary !== undefined &&
        (summary.submitted > 0 || summary.confirmed > 0 || summary.deferred > 0 || summary.dropped > 0));
    if (activity) {
      this.log.info('L1 operation poll cycle finished', {
        event: 'l1_operation_poll_cycle',
        discovered,
        readOnly: summary === undefined,
        submitted: summary?.submitted ?? 0,
        confirmed: summary?.confirmed ?? 0,
        deferred: summary?.deferred ?? 0,
        dropped: summary?.dropped ?? 0,
      });
    }
  }
}
