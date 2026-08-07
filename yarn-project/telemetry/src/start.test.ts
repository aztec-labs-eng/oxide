import { describe, expect, it, jest } from '@jest/globals';

import { NOOP_TELEMETRY_CLIENT } from './noop.js';
import { getTelemetry, initTelemetry, setTelemetryFactoryForTest } from './start.js';
import type { TelemetryClient } from './telemetry_client.js';

describe('telemetry singleton', () => {
  it('does not load the SDK when no endpoint is configured', async () => {
    const factory = jest.fn(() => Promise.resolve(NOOP_TELEMETRY_CLIENT));
    await setTelemetryFactoryForTest(factory);
    await expect(initTelemetry({ serviceName: 'oxide-test' })).resolves.toBe(NOOP_TELEMETRY_CLIENT);
    expect(factory).not.toHaveBeenCalled();
    await setTelemetryFactoryForTest();
  });

  it('memoizes concurrent initialization and exposes the initialized client', async () => {
    await setTelemetryFactoryForTest();
    let resolveFactory!: (client: TelemetryClient) => void;
    const fakeClient = { ...NOOP_TELEMETRY_CLIENT, isEnabled: () => true };
    const factory = jest.fn(
      () =>
        new Promise<TelemetryClient>(resolve => {
          resolveFactory = resolve;
        }),
    );
    await setTelemetryFactoryForTest(factory);

    const first = initTelemetry({ serviceName: 'oxide-test', metricsEndpoint: 'http://collector:4318/v1/metrics' });
    const second = initTelemetry({ serviceName: 'oxide-test', metricsEndpoint: 'http://collector:4318/v1/metrics' });
    expect(first).toBe(second);
    expect(factory).toHaveBeenCalledTimes(1);

    resolveFactory(fakeClient);
    await expect(first).resolves.toBe(fakeClient);
    expect(getTelemetry()).toBe(fakeClient);
    await setTelemetryFactoryForTest();
  });

  it('contains initialization failure and remains a no-op', async () => {
    await setTelemetryFactoryForTest(() => Promise.reject(new Error('exporter failed')));
    const initialized = await initTelemetry({
      serviceName: 'oxide-test',
      metricsEndpoint: 'http://collector:4318/v1/metrics',
    });
    expect(initialized.isEnabled()).toBe(false);
    await setTelemetryFactoryForTest();
  });
});
