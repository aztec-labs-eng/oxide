import { describe, expect, it, jest } from '@jest/globals';

import { resolveTelemetryConfig } from './config.js';

describe('resolveTelemetryConfig', () => {
  it('is disabled without a configured endpoint', () => {
    const config = resolveTelemetryConfig({ serviceName: 'oxide-test' }, {});
    expect(config.enabled).toBe(false);
    expect(config.exportIntervalMs).toBe(60_000);
    expect(config.exportTimeoutMs).toBe(30_000);
  });

  it('uses standard OTEL environment configuration', () => {
    const config = resolveTelemetryConfig(
      { serviceName: 'oxide-test' },
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
        OTEL_METRIC_EXPORT_INTERVAL: '15000',
        OTEL_METRIC_EXPORT_TIMEOUT: '5000',
      },
    );
    expect(config.enabled).toBe(true);
    expect(config.programmaticMetricsEndpoint).toBeUndefined();
    expect(config.exportIntervalMs).toBe(15_000);
    expect(config.exportTimeoutMs).toBe(5_000);
  });

  it('gives explicit configuration precedence and validates reader timings', () => {
    const warn = jest.fn<(message: string) => void>();
    const config = resolveTelemetryConfig(
      {
        serviceName: 'oxide-test',
        metricsEndpoint: 'https://collector.example/v1/metrics',
        exportIntervalMs: 10_000,
        exportTimeoutMs: 20_000,
      },
      {
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'http://ignored:4318/v1/metrics',
        OTEL_METRIC_EXPORT_INTERVAL: '90000',
      },
      warn,
    );
    expect(config.programmaticMetricsEndpoint).toBe('https://collector.example/v1/metrics');
    expect(config.exportIntervalMs).toBe(10_000);
    expect(config.exportTimeoutMs).toBe(10_000);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('honors OTEL_SDK_DISABLED', () => {
    const config = resolveTelemetryConfig(
      { serviceName: 'oxide-test' },
      { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318', OTEL_SDK_DISABLED: 'TRUE' },
    );
    expect(config.enabled).toBe(false);
  });

  it('does not enable an invalid programmatic endpoint', () => {
    const warn = jest.fn<(message: string) => void>();
    const config = resolveTelemetryConfig(
      { serviceName: 'oxide-test', metricsEndpoint: 'file:///tmp/metrics' },
      {},
      warn,
    );
    expect(config.enabled).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
