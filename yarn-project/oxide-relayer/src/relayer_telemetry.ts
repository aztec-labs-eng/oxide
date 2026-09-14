// Relayer metrics: application code calls these methods instead of OpenTelemetry types directly.
// Methods do not throw. With no OTLP endpoint configured, recording is a no-op.
import { Attributes, type Counter, type Meter, Metrics, type TelemetryClient } from '@oxide/telemetry';

import type { BatchReconciliation } from '@atlatl/atlatl-js/withdrawal_processor/index.js';

export type RelayerSubsystem = NonNullable<(typeof Attributes.RELAYER_SUBSYSTEM)['_value']>;
export type RelayerOutcome = NonNullable<(typeof Attributes.RELAYER_OUTCOME)['_value']>;
export type RelayerDeferReason = NonNullable<(typeof Attributes.RELAYER_DEFER_REASON)['_value']>;
export type RelayerStream = NonNullable<(typeof Attributes.RELAYER_STREAM)['_value']>;
export type RelayerJobStatus = NonNullable<(typeof Attributes.RELAYER_JOB_STATUS)['_value']>;

const WITHDRAWAL_JOB_STATUSES: readonly RelayerJobStatus[] = [
  'discovered',
  'proven',
  'candidate',
  'retrying',
  'unqualified',
  'failed',
];

/** The store queries the withdrawal jobs gauge needs; a subset of atlatl's WithdrawalJobStore. */
export interface WithdrawalJobCounts {
  countJobs(query?: { statuses?: RelayerJobStatus[] }): Promise<number>;
}

export class RelayerTelemetry {
  private readonly meter: Meter;
  private readonly sweepCount: Counter<typeof Metrics.RELAYER_SWEEP_COUNT>;
  private readonly l1OperationCount: Counter<typeof Metrics.RELAYER_L1_OPERATION_COUNT>;
  private readonly withdrawalCount: Counter<typeof Metrics.RELAYER_WITHDRAWAL_COUNT>;
  private readonly txStuck: Counter<typeof Metrics.RELAYER_TX_STUCK>;
  private readonly gasSpent: Counter<typeof Metrics.RELAYER_GAS_SPENT>;
  private readonly tipsReceived: Counter<typeof Metrics.RELAYER_TIPS_RECEIVED>;
  /** Epoch ms of each stream's last successful poll; the age gauge reads it at every export. */
  private readonly watcherPolls = new Map<RelayerStream, number>();
  /** Portal-token decimals; tip amounts divide by 10^decimals. Set once at startup. */
  private tipTokenDecimals = 18;
  private readonly withdrawalStores: WithdrawalJobCounts[] = [];
  private observesWithdrawalJobs = false;

  constructor(
    client: TelemetryClient,
    private readonly clock: () => number = Date.now,
  ) {
    this.meter = client.getMeter('oxide-relayer');
    this.sweepCount = this.meter.createCounter(Metrics.RELAYER_SWEEP_COUNT);
    this.l1OperationCount = this.meter.createCounter(Metrics.RELAYER_L1_OPERATION_COUNT);
    this.withdrawalCount = this.meter.createCounter(Metrics.RELAYER_WITHDRAWAL_COUNT);
    this.txStuck = this.meter.createCounter(Metrics.RELAYER_TX_STUCK);
    this.gasSpent = this.meter.createCounter(Metrics.RELAYER_GAS_SPENT);
    this.tipsReceived = this.meter.createCounter(Metrics.RELAYER_TIPS_RECEIVED);
    this.meter.createObservableGauge(Metrics.RELAYER_WATCHER_AGE, result => {
      for (const [stream, polledAt] of this.watcherPolls) {
        result.observe((this.clock() - polledAt) / 1000, { [Attributes.RELAYER_STREAM.name]: stream });
      }
    });
  }

  setTipTokenDecimals(decimals: number): void {
    this.tipTokenDecimals = decimals;
  }

  /** Seed with the process start so a stream that never completes a poll still exports a growing age. */
  watcherStarted(stream: RelayerStream): void {
    if (!this.watcherPolls.has(stream)) {
      this.watcherPolls.set(stream, this.clock());
    }
  }

  watcherPolled(stream: RelayerStream): void {
    this.watcherPolls.set(stream, this.clock());
  }

  sweepOutcome(outcome: RelayerOutcome, deferReason?: RelayerDeferReason): void {
    this.sweepCount.add(1, outcomeAttributes(outcome, deferReason));
  }

  l1OperationOutcome(outcome: RelayerOutcome, deferReason?: RelayerDeferReason): void {
    this.l1OperationCount.add(1, outcomeAttributes(outcome, deferReason));
  }

  /** Records one attempted withdrawal batch: settled jobs, their tips, and the batch tx gas. */
  withdrawalBatchReconciled(outcome: BatchReconciliation): void {
    if (outcome.settled.length > 0) {
      this.withdrawalCount.add(outcome.settled.length, { [Attributes.RELAYER_OUTCOME.name]: 'settled' });
      const tips = outcome.settled.reduce((sum, job) => sum + job.message.processorTip, 0n);
      this.tipReceived('withdrawal', tips);
    }
    if (outcome.receipt) {
      this.gasSpentWei('withdrawal', outcome.receipt.gasUsed * outcome.receipt.effectiveGasPrice);
    }
  }

  /** Tombstone counter; fed by the job store so builder, manager, and publisher tombstones all count. */
  withdrawalsFailed(count: number): void {
    if (count > 0) {
      this.withdrawalCount.add(count, { [Attributes.RELAYER_OUTCOME.name]: 'failed' });
    }
  }

  txStuckDetected(subsystem: RelayerSubsystem): void {
    this.txStuck.add(1, { [Attributes.RELAYER_SUBSYSTEM.name]: subsystem });
  }

  gasSpentWei(subsystem: RelayerSubsystem, wei: bigint): void {
    if (wei > 0n) {
      this.gasSpent.add(Number(wei) / 1e18, { [Attributes.RELAYER_SUBSYSTEM.name]: subsystem });
    }
  }

  /** Amount in portal-token base units; recorded in whole tokens. */
  tipReceived(subsystem: RelayerSubsystem, amount: bigint): void {
    if (amount > 0n) {
      this.tipsReceived.add(Number(amount) / 10 ** this.tipTokenDecimals, {
        [Attributes.RELAYER_SUBSYSTEM.name]: subsystem,
      });
    }
  }

  observeSignerBalance(readBalanceWei: () => Promise<bigint>): void {
    this.meter.createObservableGauge(Metrics.RELAYER_ETH_BALANCE, async result => {
      result.observe(Number(await readBalanceWei()) / 1e18);
    });
  }

  observeSweepBacklog(countPending: () => Promise<number>): void {
    this.meter.createObservableGauge(Metrics.RELAYER_SWEEP_PENDING, async result => {
      result.observe(await countPending());
    });
  }

  observeKnownSipas(countKnown: () => Promise<number>): void {
    this.meter.createObservableGauge(Metrics.RELAYER_KNOWN_SIPAS, async result => {
      result.observe(await countKnown());
    });
  }

  observeSdnListAge(lastRefreshedAt: () => Date): void {
    this.meter.createObservableGauge(Metrics.RELAYER_SDN_LIST_AGE, result => {
      result.observe((this.clock() - lastRefreshedAt().getTime()) / 1000);
    });
  }

  observeL1OperationBacklog(countPending: () => Promise<number>): void {
    this.meter.createObservableGauge(Metrics.RELAYER_L1_OPERATION_PENDING, async result => {
      result.observe(await countPending());
    });
  }

  /** Separate from the pending backlog: a waiting operation costs a row, never a simulation. */
  observeL1OperationWaiting(countWaiting: () => Promise<number>): void {
    this.meter.createObservableGauge(Metrics.RELAYER_L1_OPERATION_WAITING, async result => {
      result.observe(await countWaiting());
    });
  }

  observeWithdrawalJobs(store: WithdrawalJobCounts): void {
    this.withdrawalStores.push(store);
    if (this.observesWithdrawalJobs) {
      return;
    }
    this.observesWithdrawalJobs = true;
    this.meter.createObservableGauge(Metrics.RELAYER_WITHDRAWAL_JOBS, async result => {
      const counts = await Promise.all(
        WITHDRAWAL_JOB_STATUSES.map(async status => {
          const storeCounts = await Promise.all(
            this.withdrawalStores.map(withdrawalStore => withdrawalStore.countJobs({ statuses: [status] })),
          );
          return storeCounts.reduce((sum, count) => sum + count, 0);
        }),
      );
      WITHDRAWAL_JOB_STATUSES.forEach((status, i) =>
        result.observe(counts[i], { [Attributes.RELAYER_JOB_STATUS.name]: status }),
      );
    });
  }
}

function outcomeAttributes(outcome: RelayerOutcome, deferReason?: RelayerDeferReason) {
  return {
    [Attributes.RELAYER_OUTCOME.name]: outcome,
    ...(deferReason !== undefined ? { [Attributes.RELAYER_DEFER_REASON.name]: deferReason } : {}),
  };
}
