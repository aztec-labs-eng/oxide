import { createLogger } from '@aztec/foundation/log';

const log = createLogger('oxide:l1-observer:checks');

export type CheckName = 'nodes' | 'l2_tips' | 'withdrawals' | 'sipa_sweeps';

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
}

export async function runCheck<T>(
  name: CheckName,
  run: () => Promise<CheckResult<T>>,
  timeoutMs: number,
): Promise<CheckOutcome<T>> {
  try {
    const result = await withTimeout(run(), timeoutMs, name);
    for (const failure of result.failures) {
      log.warn(`check ${name} failed for label ${failure.label}: ${failure.error.message}`, {
        check: name,
        label: failure.label,
      });
    }
    return { name, value: result.value, failed: result.failures.length > 0 };
  } catch (error) {
    log.error(`check ${name} failed: ${(error as Error).message}`, error, { check: name });
    return { name, failed: true };
  }
}

export function labelFailure(label: string, error: unknown): LabelFailure {
  return { label, error: error instanceof Error ? error : new Error(String(error)) };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, name: CheckName): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`check ${name} did not finish within ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
