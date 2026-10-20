import type { TelemetryClient } from '@oxide/telemetry';

import { describe, expect, it, jest } from '@jest/globals';

import { ResolverTelemetry } from './resolver_telemetry.js';

type Callback = (result: { observe: (value: number) => void }) => void | Promise<void>;

function fakeClient(): { client: TelemetryClient; gauges: Map<string, Callback> } {
  const gauges = new Map<string, Callback>();
  const meter = {
    createCounter: () => ({ add: () => {} }),
    createHistogram: () => ({ record: () => {} }),
    createObservableGauge: (definition: { name: string }, callback: Callback) => {
      gauges.set(definition.name, callback);
      return { close: () => {} };
    },
  };
  return { client: { getMeter: () => meter } as unknown as TelemetryClient, gauges };
}

async function observe(gauges: Map<string, Callback>, name: string): Promise<number[]> {
  const observe = jest.fn<(value: number) => void>();
  await gauges.get(name)!({ observe });
  return observe.mock.calls.map(([value]) => value);
}

describe('ResolverTelemetry funded backlog', () => {
  const NOW = Date.parse('2026-08-22T12:00:00Z');

  it('reports the age of the oldest funded resolution and the stuck count', async () => {
    const { client, gauges } = fakeClient();
    const readBacklog = jest.fn((_stuckBefore: Date) =>
      Promise.resolve({ oldestFundedAt: new Date(NOW - 5_400_000), stuck: 2 }),
    );
    new ResolverTelemetry(client, () => NOW).observeFundedBacklog(readBacklog, 3600);

    expect(await observe(gauges, 'oxide.resolver.sipa.funded_oldest_age')).toEqual([5400]);
    expect(await observe(gauges, 'oxide.resolver.sipa.funded_stuck')).toEqual([2]);
    expect(readBacklog).toHaveBeenCalledWith(new Date(NOW - 3_600_000));
  });

  it('reports 0 when no resolution is funded', async () => {
    const { client, gauges } = fakeClient();
    new ResolverTelemetry(client, () => NOW).observeFundedBacklog(() => Promise.resolve({ stuck: 0 }), 3600);

    expect(await observe(gauges, 'oxide.resolver.sipa.funded_oldest_age')).toEqual([0]);
    expect(await observe(gauges, 'oxide.resolver.sipa.funded_stuck')).toEqual([0]);
  });
});
