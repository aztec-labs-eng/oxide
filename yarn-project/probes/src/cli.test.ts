import type { Meter, TelemetryClient } from '@oxide/telemetry';

import { describe, expect, it, jest } from '@jest/globals';

import { TELEMETRY_GRACE_MS, main, runAndExit } from './cli.js';
import { type Probe, ProbeSkipped } from './runner.js';

function deps(run: Probe['run'], events: string[]) {
  const meter = {
    createGauge: (definition: { name: string }) => ({
      record: (value: number) => events.push(`${definition.name}=${value}`),
    }),
    createHistogram: () => ({ record: () => {} }),
  } as unknown as Meter;
  const client: TelemetryClient = {
    isEnabled: () => true,
    getMeter: () => meter,
    flush: () => Promise.resolve(void events.push('flush')),
    stop: () => Promise.resolve(void events.push('stop')),
  };
  return {
    probes: new Map([['refund_dry_run' as const, (): Probe => ({ name: 'refund_dry_run', run })]]),
    initTelemetry: () => Promise.resolve(client),
    env: { OXIDE_PROBE_TIMEOUT_SECONDS: '1' },
  };
}

describe('main', () => {
  it.each([
    ['passes', () => Promise.resolve(), 0, ['oxide.probe.success=1']],
    ['skips', () => Promise.reject(new ProbeSkipped('not frozen')), 0, []],
    ['fails', () => Promise.reject(new Error('boom')), 1, ['oxide.probe.success=0']],
  ])('returns the exit code when the probe %s, after it flushes the metrics', async (_, run, code, success) => {
    const events: string[] = [];
    await expect(main(['refund_dry_run'], deps(run, events))).resolves.toBe(code);
    expect(events).toEqual([...success, expect.stringMatching(/^oxide\.probe\.last_run=/), 'flush', 'stop']);
  });

  it('rejects an unknown probe', async () => {
    await expect(
      main(
        ['nope'],
        deps(() => Promise.resolve(), []),
      ),
    ).rejects.toThrow('Usage: main.js <refund_dry_run>');
  });

  it('gives up when telemetry does not start', async () => {
    jest.useFakeTimers();
    try {
      const pending = main(['refund_dry_run'], {
        ...deps(() => Promise.resolve(), []),
        initTelemetry: () => new Promise(() => {}),
      });
      jest.advanceTimersByTime(1000 + TELEMETRY_GRACE_MS);
      await expect(pending).rejects.toThrow('did not finish');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('runAndExit', () => {
  it.each([
    ['the probe passes', ['refund_dry_run'], () => Promise.resolve(), 0],
    ['the probe skips', ['refund_dry_run'], () => Promise.reject(new ProbeSkipped('not frozen')), 0],
    ['the probe fails', ['refund_dry_run'], () => Promise.reject(new Error('boom')), 1],
    ['the probe is unknown', ['nope'], () => Promise.resolve(), 1],
  ])('exits with the code when %s', async (_, argv, run, code) => {
    const exit = jest.fn<(code: number) => void>();
    const logError = jest.fn<(message: string) => void>();
    await runAndExit(argv, deps(run, []), exit, logError);
    expect(exit).toHaveBeenCalledWith(code);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledTimes(argv[0] === 'nope' ? 1 : 0);
  });
});
