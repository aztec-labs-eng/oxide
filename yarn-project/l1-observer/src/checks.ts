import { createLogger } from '@aztec-labs/foundation/log';

import type { Attributes } from '@oxide/telemetry';

const log = createLogger('oxide:l1-observer:checks');

const SCAN_SHARE_OF_TIMEOUT = 0.5;

export type CheckName = NonNullable<(typeof Attributes.L1_OBSERVER_CHECK_NAME)['allowedValues']>[number];

export interface LabelFailure {
  label: string;
  error: Error;
}

export interface CheckResult<T> {
  value: T;
  failures: LabelFailure[];
}

export interface CheckOutcome<T> {
  name: CheckName;
  value?: T;
  failed: boolean;
  failedLabels?: string[];
}

export interface Deadline {
  expired: boolean;
  stopScan: boolean;
}

export async function runCheck<T>(
  name: CheckName,
  run: (deadline: Deadline) => Promise<CheckResult<T>>,
  timeoutMs: number,
): Promise<CheckOutcome<T>> {
  try {
    const result = await withTimeout(run, timeoutMs, name);
    for (const failure of result.failures) {
      log.warn(`check ${name} failed for label ${failure.label}: ${failure.error.message}`, {
        check: name,
        label: failure.label,
      });
    }
    return {
      name,
      value: result.value,
      failed: result.failures.length > 0,
      failedLabels: result.failures.map(failure => failure.label),
    };
  } catch (error) {
    log.error(`check ${name} failed: ${(error as Error).message}`, error, { check: name });
    return { name, failed: true };
  }
}

export interface LabelTask<T> {
  labels: string[];
  run: () => Promise<T>;
}

export async function settleLabels<T>(tasks: LabelTask<T>[]): Promise<CheckResult<Map<string, T>>> {
  const settled = await Promise.allSettled(tasks.map(task => task.run()));
  const value = new Map<string, T>();
  const failures: LabelFailure[] = [];
  settled.forEach((result, index) => {
    for (const label of tasks[index].labels) {
      if (result.status === 'fulfilled') {
        value.set(label, result.value);
      } else {
        failures.push(labelFailure(label, result.reason));
      }
    }
  });
  return { value, failures };
}

export function labelFailure(label: string, error: unknown): LabelFailure {
  return { label, error: error instanceof Error ? error : new Error(String(error)) };
}

function withTimeout<T>(run: (deadline: Deadline) => Promise<T>, timeoutMs: number, name: CheckName): Promise<T> {
  const deadline: Deadline = { expired: false, stopScan: false };
  let timer: NodeJS.Timeout | undefined;
  const scanTimer = setTimeout(() => {
    deadline.stopScan = true;
  }, timeoutMs * SCAN_SHARE_OF_TIMEOUT);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      deadline.expired = true;
      reject(new Error(`check ${name} did not finish within ${timeoutMs} ms`));
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve().then(() => run(deadline)), timeout]).finally(() => {
    clearTimeout(timer);
    clearTimeout(scanTimer);
  });
}
