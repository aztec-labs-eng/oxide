import { Attributes, type Counter, type Histogram, type Meter, Metrics, type TelemetryClient } from '@oxide/telemetry';

export type ResolveOutcome = NonNullable<(typeof Attributes.RESOLVER_OUTCOME)['_value']>;
export type BroadcastOutcome = NonNullable<(typeof Attributes.RESOLVER_BROADCAST_OUTCOME)['_value']>;
export type SipaStateAttribute = NonNullable<(typeof Attributes.RESOLVER_SIPA_STATE)['_value']>;
export type OperationKind = NonNullable<(typeof Attributes.RESOLVER_OPERATION_KIND)['_value']>;

const FLUSH_TIMEOUT_MS = 500;

export class ResolverTelemetry {
  private readonly meter: Meter;
  private readonly resolveCount: Counter<typeof Metrics.RESOLVER_RESOLVE_COUNT>;
  private readonly resolveDuration: Histogram<typeof Metrics.RESOLVER_RESOLVE_DURATION>;
  private readonly proofDurationHistogram: Histogram<typeof Metrics.RESOLVER_PROOF_DURATION>;
  private readonly sipaFunded: Counter<typeof Metrics.RESOLVER_SIPA_FUNDED>;
  private readonly broadcastCount: Counter<typeof Metrics.RESOLVER_BROADCAST_COUNT>;
  private readonly sipaExpired: Counter<typeof Metrics.RESOLVER_SIPA_EXPIRED>;
  /** Epoch ms of the last successful watcher poll; the age gauge reads it at every export. */
  private lastPollAt?: number;
  /** Blocks between tip and cursor at the start of the latest poll. */
  private lastScanLag?: number;
  /** Unswept broadcast SIPAs and the oldest one's age, from the latest reconcile. */
  private unswept?: { count: number; oldestAgeSeconds: number };
  /** Open L1 operations by kind, and when the operation monitor last completed a cycle. */
  private openOperations?: Record<OperationKind, { count: number; oldestAgeSeconds: number }>;
  private lastMonitorRunAt?: number;

  constructor(
    private readonly client: TelemetryClient,
    private readonly clock: () => number = Date.now,
  ) {
    this.meter = client.getMeter('oxide-resolver');
    this.resolveCount = this.meter.createCounter(Metrics.RESOLVER_RESOLVE_COUNT);
    this.resolveDuration = this.meter.createHistogram(Metrics.RESOLVER_RESOLVE_DURATION);
    this.proofDurationHistogram = this.meter.createHistogram(Metrics.RESOLVER_PROOF_DURATION);
    this.sipaFunded = this.meter.createCounter(Metrics.RESOLVER_SIPA_FUNDED);
    this.broadcastCount = this.meter.createCounter(Metrics.RESOLVER_BROADCAST_COUNT);
    this.sipaExpired = this.meter.createCounter(Metrics.RESOLVER_SIPA_EXPIRED);
  }

  // ── Gateway ─────────────────────────────────────────────────────────────────

  resolveCompleted(outcome: ResolveOutcome, durationSeconds: number): void {
    const attributes = { [Attributes.RESOLVER_OUTCOME.name]: outcome };
    this.resolveCount.add(1, attributes);
    this.resolveDuration.record(durationSeconds, attributes);
  }

  proofGenerated(durationSeconds: number): void {
    this.proofDurationHistogram.record(durationSeconds);
  }

  async flushBounded(): Promise<void> {
    await Promise.race([
      this.client.flush(),
      new Promise<void>(resolve => setTimeout(resolve, FLUSH_TIMEOUT_MS).unref()),
    ]);
  }

  // ── Watcher ─────────────────────────────────────────────────────────────────
  watcherStarted(): void {
    this.lastPollAt ??= this.clock();
    this.meter.createObservableGauge(Metrics.RESOLVER_WATCHER_AGE, result => {
      if (this.lastPollAt !== undefined) {
        result.observe((this.clock() - this.lastPollAt) / 1000);
      }
    });
    this.meter.createObservableGauge(Metrics.RESOLVER_SCAN_LAG, result => {
      if (this.lastScanLag !== undefined) {
        result.observe(this.lastScanLag);
      }
    });
    this.meter.createObservableGauge(Metrics.RESOLVER_UNSWEPT_COUNT, result => {
      if (this.unswept !== undefined) {
        result.observe(this.unswept.count);
      }
    });
    this.meter.createObservableGauge(Metrics.RESOLVER_UNSWEPT_OLDEST_AGE, result => {
      if (this.unswept !== undefined) {
        result.observe(this.unswept.oldestAgeSeconds);
      }
    });
  }

  watcherPolled(): void {
    this.lastPollAt = this.clock();
  }

  observeOperationMonitor(): void {
    this.meter.createObservableGauge(Metrics.RESOLVER_OPERATION_OPEN, result => {
      for (const [kind, open] of Object.entries(this.openOperations ?? {})) {
        result.observe(open.count, { [Attributes.RESOLVER_OPERATION_KIND.name]: kind as OperationKind });
      }
    });
    this.meter.createObservableGauge(Metrics.RESOLVER_OPERATION_OLDEST_AGE, result => {
      for (const [kind, open] of Object.entries(this.openOperations ?? {})) {
        result.observe(open.oldestAgeSeconds, { [Attributes.RESOLVER_OPERATION_KIND.name]: kind as OperationKind });
      }
    });
    this.meter.createObservableGauge(Metrics.RESOLVER_OPERATION_MONITOR_AGE, result => {
      if (this.lastMonitorRunAt !== undefined) {
        result.observe((this.clock() - this.lastMonitorRunAt) / 1000);
      }
    });
  }

  openL1Operations(byKind: Record<OperationKind, { count: number; oldestAgeSeconds: number }>): void {
    this.openOperations = byKind;
  }

  operationMonitorRan(): void {
    this.lastMonitorRunAt = this.clock();
  }

  unsweptSipas(count: number, oldestAgeSeconds: number): void {
    this.unswept = { count, oldestAgeSeconds };
  }

  scanLag(blocks: bigint): void {
    this.lastScanLag = Number(blocks);
  }

  sipasFunded(count: number): void {
    if (count > 0) {
      this.sipaFunded.add(count);
    }
  }

  broadcastOutcome(outcome: BroadcastOutcome): void {
    this.broadcastCount.add(1, { [Attributes.RESOLVER_BROADCAST_OUTCOME.name]: outcome });
  }

  sipasExpired(count: number): void {
    if (count > 0) {
      this.sipaExpired.add(count);
    }
  }

  observeResolutions(countByState: () => Promise<Partial<Record<SipaStateAttribute, number>>>): void {
    this.meter.createObservableGauge(Metrics.RESOLVER_RESOLUTIONS, async result => {
      const counts = await countByState();
      for (const state of ['unfunded', 'funded', 'broadcasted', 'blocked'] as const) {
        result.observe(counts[state] ?? 0, { [Attributes.RESOLVER_SIPA_STATE.name]: state });
      }
    });
  }

  observeSdnListAge(lastRefreshedAt: () => Date): void {
    this.meter.createObservableGauge(Metrics.RESOLVER_SDN_LIST_AGE, result => {
      result.observe((this.clock() - lastRefreshedAt().getTime()) / 1000);
    });
  }

  observeFeeJuice(readBalance: () => Promise<bigint>): void {
    this.meter.createObservableGauge(Metrics.RESOLVER_FEE_JUICE_BALANCE, async result => {
      result.observe(Number(await readBalance()) / 1e18);
    });
  }
}
