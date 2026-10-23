import type { Meter } from '@oxide/telemetry';

import { describe, expect, it } from '@jest/globals';

import { type Probe, ProbeSkipped, type StepFn, runProbe } from './runner.js';

type Record = { metric: string; value: number; attributes: unknown };

function fakeMeter(records: Record[]): Meter {
  const instrument = (metric: string) => ({
    record: (value: number, attributes?: unknown) => records.push({ metric, value, attributes }),
  });
  return {
    createGauge: (definition: { name: string }) => instrument(definition.name),
    createHistogram: (definition: { name: string }) => instrument(definition.name),
  } as unknown as Meter;
}

function probe(run: (step: StepFn) => Promise<void>): Probe {
  return { name: 'refund_dry_run', run };
}

async function run(target: Probe, timeoutMs = 1000) {
  const records: Record[] = [];
  let clock = 0;
  const outcome = await runProbe(target, { meter: fakeMeter(records), timeoutMs, now: () => (clock += 1000) });
  const values = (metric: string) => records.filter(r => r.metric === metric);
  return { outcome, values };
}

const PROBE = { 'oxide.probe.name': 'refund_dry_run' };

describe('runProbe', () => {
  it('records success, last run and each step duration', async () => {
    const { outcome, values } = await run(
      probe(async step => {
        await step('build', () => Promise.resolve());
        await step('eth_call', () => Promise.resolve());
      }),
    );
    expect(outcome).toBe('passed');
    expect(values('oxide.probe.step.duration')).toEqual([
      { metric: 'oxide.probe.step.duration', value: 1, attributes: { ...PROBE, 'oxide.probe.step_name': 'build' } },
      { metric: 'oxide.probe.step.duration', value: 1, attributes: { ...PROBE, 'oxide.probe.step_name': 'eth_call' } },
    ]);
    expect(values('oxide.probe.success')).toEqual([{ metric: 'oxide.probe.success', value: 1, attributes: PROBE }]);
    expect(values('oxide.probe.last_run')).toEqual([{ metric: 'oxide.probe.last_run', value: 5, attributes: PROBE }]);
  });

  it('records 0 and no duration for a failed step', async () => {
    const { outcome, values } = await run(
      probe(async step => {
        await step('build', () => Promise.reject(new Error('boom')));
      }),
    );
    expect(outcome).toBe('failed');
    expect(values('oxide.probe.step.duration')).toEqual([]);
    expect(values('oxide.probe.success')[0].value).toBe(0);
    expect(values('oxide.probe.last_run')).toHaveLength(1);
  });

  it('records only the last run for a skip', async () => {
    const { outcome, values } = await run(probe(() => Promise.reject(new ProbeSkipped('portal not frozen'))));
    expect(outcome).toBe('skipped');
    expect(values('oxide.probe.success')).toEqual([]);
    expect(values('oxide.probe.last_run')).toHaveLength(1);
  });

  it('fails a probe that does not finish in time', async () => {
    const { outcome, values } = await run(
      probe(() => new Promise(() => {})),
      10,
    );
    expect(outcome).toBe('failed');
    expect(values('oxide.probe.success')[0].value).toBe(0);
  });
});
