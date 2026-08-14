import type {
  Counter,
  Gauge,
  Histogram,
  Meter,
  ObservableHandle,
  TelemetryClient,
  UpDownCounter,
} from '@oxide/telemetry';

import { describe, expect, it } from '@jest/globals';

import { GatewayError, ResolveStageError, classifyResolveError } from './gateway.js';
import { ResolverTelemetry } from './resolver_telemetry.js';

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

function setup(): { meter: FakeMeter; telemetry: ResolverTelemetry; tick: (ms: number) => void } {
  const meter = new FakeMeter();
  let nowMs = 5_000_000;
  const client: TelemetryClient = {
    isEnabled: () => true,
    getMeter: () => meter,
    flush: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  };
  const telemetry = new ResolverTelemetry(client, () => nowMs);
  return { meter, telemetry, tick: ms => (nowMs += ms) };
}

describe('ResolverTelemetry', () => {
  it('records resolve outcomes with matching duration attributes', () => {
    const { meter, telemetry } = setup();
    telemetry.resolveCompleted('success', 4.2);
    telemetry.resolveCompleted('rate_limited', 0.01);

    expect(meter.measurements).toEqual([
      { metric: 'oxide.resolver.resolve.count', value: 1, attributes: { 'oxide.resolver.outcome': 'success' } },
      { metric: 'oxide.resolver.resolve.duration', value: 4.2, attributes: { 'oxide.resolver.outcome': 'success' } },
      { metric: 'oxide.resolver.resolve.count', value: 1, attributes: { 'oxide.resolver.outcome': 'rate_limited' } },
      {
        metric: 'oxide.resolver.resolve.duration',
        value: 0.01,
        attributes: { 'oxide.resolver.outcome': 'rate_limited' },
      },
    ]);
  });

  it('reports watcher age from the last successful poll and the latest scan lag', async () => {
    const { meter, telemetry, tick } = setup();
    telemetry.watcherStarted();
    tick(24_000);
    telemetry.watcherPolled();
    telemetry.scanLag(7n);
    tick(6_000);

    expect(await meter.observe('oxide.resolver.watcher.age')).toEqual([
      { metric: 'oxide.resolver.watcher.age', value: 6 },
    ]);
    expect(await meter.observe('oxide.resolver.scan.lag')).toEqual([{ metric: 'oxide.resolver.scan.lag', value: 7 }]);
  });

  it('observes resolutions per state, defaulting absent states to zero', async () => {
    const { meter, telemetry } = setup();
    telemetry.watcherStarted();
    telemetry.observeResolutions(() => Promise.resolve({ unfunded: 3, funded: 1 }));

    expect(await meter.observe('oxide.resolver.resolutions')).toEqual([
      { metric: 'oxide.resolver.resolutions', value: 3, attributes: { 'oxide.resolver.sipa_state': 'unfunded' } },
      { metric: 'oxide.resolver.resolutions', value: 1, attributes: { 'oxide.resolver.sipa_state': 'funded' } },
      { metric: 'oxide.resolver.resolutions', value: 0, attributes: { 'oxide.resolver.sipa_state': 'broadcasted' } },
    ]);
  });

  it('skips zero-value funded and expired counts', () => {
    const { meter, telemetry } = setup();
    telemetry.sipasFunded(0);
    telemetry.sipasExpired(0);
    telemetry.sipasFunded(2);

    expect(meter.measurements).toEqual([{ metric: 'oxide.resolver.sipa.funded', value: 2, attributes: undefined }]);
  });

  it('bounds a hung flush', async () => {
    const meter = new FakeMeter();
    const client: TelemetryClient = {
      isEnabled: () => true,
      getMeter: () => meter,
      flush: () => new Promise<void>(() => {}),
      stop: () => Promise.resolve(),
    };
    const telemetry = new ResolverTelemetry(client);
    await expect(telemetry.flushBounded()).resolves.toBeUndefined();
  }, 3_000);
});

describe('classifyResolveError', () => {
  const cases: Array<[unknown, string]> = [
    [new GatewayError(429, 'rate limit exceeded'), 'rate_limited'],
    [new GatewayError(503, 'rate limiter unavailable'), 'limiter_unavailable'],
    [new GatewayError(503, 'watcher not initialized'), 'watcher_uninitialized'],
    [new GatewayError(400, 'expected /{sender}/{data}.json'), 'invalid_request'],
    [new GatewayError(405, 'method not allowed'), 'invalid_request'],
    [new Error('name not registered: 0xabc'), 'unknown_name'],
    [new Error('nonce space exhausted for 0xabc:123'), 'nonce_exhausted'],
    [new Error('assertion failed: nonce out of range'), 'nonce_exhausted'],
    [new ResolveStageError('proof', new Error('bb crashed')), 'proof_error'],
    [new ResolveStageError('store', new Error('connection refused')), 'store_error'],
    [new Error('something else'), 'internal_error'],
    ['not even an error', 'internal_error'],
  ];

  it.each(cases)('classifies %s', (err, expected) => {
    expect(classifyResolveError(err)).toBe(expected);
  });

  it('keeps the cause message on stage errors so log lines and response bodies are unchanged', () => {
    expect(new ResolveStageError('proof', new Error('bb crashed')).message).toBe('bb crashed');
  });
});
