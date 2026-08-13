import { EthAddress } from '@aztec/aztec.js/addresses';

import type {
  Counter,
  Gauge,
  Histogram,
  Meter,
  ObservableHandle,
  TelemetryClient,
  UpDownCounter,
} from '@oxide/telemetry';

import type { BatchReconciliation } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { describe, expect, it } from '@jest/globals';
import { type TransactionReceipt, encodeEventTopics, erc20Abi, numberToHex } from 'viem';

import { rewardPaidTo } from './deposits/submitter.js';
import { RelayerTelemetry } from './relayer_telemetry.js';

interface Measurement {
  metric: string;
  value: number;
  attributes?: Record<string, string | number | boolean>;
}

type ObservableCallback = (result: {
  observe(value: number, attributes?: Record<string, string | number | boolean>): void;
}) => void | Promise<void>;

/** Records every measurement instead of exporting; observable gauges run on demand via observe(). */
class FakeMeter implements Meter {
  readonly measurements: Measurement[] = [];
  private readonly observables = new Map<string, ObservableCallback>();

  createCounter(definition: { name: string }): Counter<never> {
    return this.recordingInstrument(definition.name);
  }
  createUpDownCounter(definition: { name: string }): UpDownCounter<never> {
    return this.recordingInstrument(definition.name);
  }
  createGauge(definition: { name: string }): Gauge<never> {
    return this.recordingInstrument(definition.name);
  }
  createHistogram(definition: { name: string }): Histogram<never> {
    return this.recordingInstrument(definition.name);
  }
  createObservableGauge(definition: { name: string }, callback: ObservableCallback): ObservableHandle {
    this.observables.set(definition.name, callback);
    return { close: () => this.observables.delete(definition.name) };
  }

  /** Runs one observable gauge callback and returns what it observed. */
  async observe(metric: string): Promise<Measurement[]> {
    const observed: Measurement[] = [];
    await this.observables.get(metric)!({
      observe: (value, attributes) => observed.push({ metric, value, attributes }),
    });
    return observed;
  }

  private recordingInstrument(metric: string) {
    const record = (value: number, attributes?: Record<string, string | number | boolean>): void => {
      this.measurements.push({ metric, value, attributes });
    };
    return { add: record, record };
  }
}

function fakeClient(meter: FakeMeter): TelemetryClient {
  return {
    isEnabled: () => true,
    getMeter: () => meter,
    flush: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  };
}

function setup(): { meter: FakeMeter; telemetry: RelayerTelemetry; tick: (ms: number) => void } {
  const meter = new FakeMeter();
  let nowMs = 1_000_000;
  const telemetry = new RelayerTelemetry(fakeClient(meter), () => nowMs);
  return { meter, telemetry, tick: ms => (nowMs += ms) };
}

describe('RelayerTelemetry', () => {
  it('reports watcher age from the last successful poll', async () => {
    const { meter, telemetry, tick } = setup();
    telemetry.watcherStarted('sipa_broadcaster');
    tick(30_000);
    telemetry.watcherPolled('l1_transfer_discovery');
    tick(10_000);

    const observed = await meter.observe('oxide.relayer.watcher.age');
    expect(observed).toEqual([
      {
        metric: 'oxide.relayer.watcher.age',
        value: 40,
        attributes: { 'oxide.relayer.stream': 'sipa_broadcaster' },
      },
      {
        metric: 'oxide.relayer.watcher.age',
        value: 10,
        attributes: { 'oxide.relayer.stream': 'l1_transfer_discovery' },
      },
    ]);
  });

  it('does not move a seeded stream timestamp backwards', async () => {
    const { meter, telemetry, tick } = setup();
    telemetry.watcherPolled('sipa_broadcaster');
    tick(5_000);
    telemetry.watcherStarted('sipa_broadcaster');

    const observed = await meter.observe('oxide.relayer.watcher.age');
    expect(observed[0].value).toBe(5);
  });

  it('records outcomes with the defer reason only when given', () => {
    const { meter, telemetry } = setup();
    telemetry.sweepOutcome('submitted');
    telemetry.sweepOutcome('deferred', 'unprofitable');
    telemetry.l1OperationOutcome('deferred', 'other');

    expect(meter.measurements).toEqual([
      { metric: 'oxide.relayer.sweep.count', value: 1, attributes: { 'oxide.relayer.outcome': 'submitted' } },
      {
        metric: 'oxide.relayer.sweep.count',
        value: 1,
        attributes: { 'oxide.relayer.outcome': 'deferred', 'oxide.relayer.defer_reason': 'unprofitable' },
      },
      {
        metric: 'oxide.relayer.l1_operation.count',
        value: 1,
        attributes: { 'oxide.relayer.outcome': 'deferred', 'oxide.relayer.defer_reason': 'other' },
      },
    ]);
  });

  it('records settled withdrawals, their tips, and the batch gas', () => {
    const { meter, telemetry } = setup();
    telemetry.setTipTokenDecimals(6);
    const outcome = {
      receipt: { gasUsed: 100_000n, effectiveGasPrice: 2_000_000_000n } as TransactionReceipt,
      settled: [{ message: { processorTip: 1_500_000n } }, { message: { processorTip: 500_000n } }],
      retrying: 1,
      failed: 0,
    } as unknown as BatchReconciliation;

    telemetry.withdrawalBatchReconciled(outcome);

    expect(meter.measurements).toEqual([
      { metric: 'oxide.relayer.withdrawal.count', value: 2, attributes: { 'oxide.relayer.outcome': 'settled' } },
      { metric: 'oxide.relayer.tips.received', value: 2, attributes: { 'oxide.relayer.subsystem': 'withdrawal' } },
      { metric: 'oxide.relayer.gas.spent', value: 0.0002, attributes: { 'oxide.relayer.subsystem': 'withdrawal' } },
    ]);
  });

  it('skips zero-value tips, gas, and failure counts', () => {
    const { meter, telemetry } = setup();
    telemetry.tipReceived('deposit_sweep', 0n);
    telemetry.gasSpentWei('withdrawal', 0n);
    telemetry.withdrawalsFailed(0);
    telemetry.withdrawalBatchReconciled({ settled: [], retrying: 2, failed: 0 } as unknown as BatchReconciliation);

    expect(meter.measurements).toEqual([]);
  });

  it('observes withdrawal job counts by status', async () => {
    const { meter, telemetry } = setup();
    const counts: Record<string, number> = { discovered: 3, proven: 2, candidate: 0, retrying: 1 };
    telemetry.observeWithdrawalJobs({
      countJobs: query => Promise.resolve(counts[query!.statuses![0]] ?? 0),
    });

    const observed = await meter.observe('oxide.relayer.withdrawal.jobs');
    expect(observed).toHaveLength(6);
    expect(observed[0]).toEqual({
      metric: 'oxide.relayer.withdrawal.jobs',
      value: 3,
      attributes: { 'oxide.relayer.job_status': 'discovered' },
    });
  });
});

describe('rewardPaidTo', () => {
  const TOKEN = EthAddress.random();
  const RECEIVER = EthAddress.random();
  const OTHER = EthAddress.random();

  function transferLog(token: EthAddress, from: EthAddress, to: EthAddress, value: bigint) {
    return {
      address: token.toString(),
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: from.toString() as `0x${string}`, to: to.toString() as `0x${string}` },
      }),
      data: numberToHex(value, { size: 32 }),
    };
  }

  function receiptWith(logs: unknown[]): TransactionReceipt {
    return { logs } as TransactionReceipt;
  }

  it('sums portal-token transfers to the receiver and ignores everything else', () => {
    const receipt = receiptWith([
      transferLog(TOKEN, OTHER, RECEIVER, 700n),
      transferLog(TOKEN, OTHER, RECEIVER, 300n),
      // The swept balance moves to the pool, not the receiver.
      transferLog(TOKEN, RECEIVER, OTHER, 5_000n),
      // Another token paying the receiver is not a portal-token reward.
      transferLog(OTHER, OTHER, RECEIVER, 999n),
    ]);
    expect(rewardPaidTo(receipt, TOKEN, RECEIVER)).toBe(1000n);
  });

  it('returns zero for a receipt with no matching transfers', () => {
    expect(rewardPaidTo(receiptWith([]), TOKEN, RECEIVER)).toBe(0n);
    expect(rewardPaidTo(receiptWith([transferLog(TOKEN, RECEIVER, OTHER, 1n)]), TOKEN, RECEIVER)).toBe(0n);
  });

  it('tolerates undecodable logs', () => {
    const junk = { address: TOKEN.toString(), topics: ['0xdead'], data: '0x' };
    const receipt = receiptWith([junk, transferLog(TOKEN, OTHER, RECEIVER, 42n)]);
    expect(rewardPaidTo(receipt, TOKEN, RECEIVER)).toBe(42n);
  });
});
