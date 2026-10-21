import { type Logger, createLogger } from '@aztec-labs/foundation/log';

import { Attributes, type Meter, Metrics } from '@oxide/telemetry';

export type ProbeName = NonNullable<(typeof Attributes.PROBE_NAME)['allowedValues']>[number];

/** Times one step of a probe. The runner records the duration only when the step succeeds. */
export type StepFn = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

export interface Probe {
  readonly name: ProbeName;
  run(step: StepFn): Promise<void>;
}

/** A probe throws this when it has nothing to check yet. The run then records no success value. */
export class ProbeSkipped extends Error {}

export type ProbeOutcome = 'passed' | 'skipped' | 'failed';

export interface RunOptions {
  meter: Meter;
  timeoutMs: number;
  now?: () => number;
  log?: Logger;
}

/**
 * Runs `probe` once. It records `oxide.probe.last_run` and the step durations on each run, and `oxide.probe.success`
 * only when the run passed or failed.
 */
export async function runProbe(probe: Probe, options: RunOptions): Promise<ProbeOutcome> {
  const now = options.now ?? Date.now;
  const log = options.log ?? createLogger(`oxide:probes:${probe.name}`);
  const probeAttributes = { [Attributes.PROBE_NAME.name]: probe.name };
  const durations = options.meter.createHistogram(Metrics.PROBE_STEP_DURATION);

  const step: StepFn = async (name, fn) => {
    const start = now();
    const value = await fn();
    const seconds = (now() - start) / 1000;
    durations.record(seconds, { ...probeAttributes, [Attributes.PROBE_STEP_NAME.name]: name });
    log.info(`Step ${name} took ${seconds.toFixed(1)}s`);
    return value;
  };

  let outcome: ProbeOutcome;
  try {
    await withTimeout(probe.run(step), options.timeoutMs);
    outcome = 'passed';
  } catch (err) {
    outcome = err instanceof ProbeSkipped ? 'skipped' : 'failed';
    log[outcome === 'skipped' ? 'info' : 'error'](`Probe ${outcome}: ${String(err)}`);
  }
  if (outcome !== 'skipped') {
    options.meter.createGauge(Metrics.PROBE_SUCCESS).record(outcome === 'passed' ? 1 : 0, probeAttributes);
  }
  options.meter.createGauge(Metrics.PROBE_LAST_RUN).record(now() / 1000, probeAttributes);
  log.info(`Probe ${probe.name} ${outcome}`);
  return outcome;
}

async function withTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Probe did not finish in ${timeoutMs / 1000}s`)), timeoutMs);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
