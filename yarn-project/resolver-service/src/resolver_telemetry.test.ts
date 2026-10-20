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

describe('ResolverTelemetry oldest funded', () => {
  const NOW = Date.parse('2026-08-22T12:00:00Z');

  it.each([
    [new Date(NOW - 5_400_000), 5400],
    [undefined, 0],
  ])('reports the age of the oldest funded resolution %s as %s with one store read', async (oldest, age) => {
    const { client, gauges } = fakeClient();
    const oldestFundedAt = jest.fn(() => Promise.resolve(oldest));
    new ResolverTelemetry(client, () => NOW).observeOldestFunded(oldestFundedAt);

    expect(await observe(gauges, 'oxide.resolver.sipa.funded_oldest_age')).toEqual([age]);
    expect(oldestFundedAt).toHaveBeenCalledTimes(1);
  });
});
