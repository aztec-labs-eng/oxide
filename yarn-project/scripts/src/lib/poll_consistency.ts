export interface RetryOptions {
  /** Give up (rethrowing the last failure) after this long. */
  timeoutMs?: number;
  /** Delay between attempts. */
  intervalMs?: number;
}

/**
 * Retries until the attempt doesn't throw, necessary due to inconsistent reads after performing write operations on L1.
 */
export async function retryUntilConsistent<T>(attempt: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const { timeoutMs = 60_000, intervalMs = 3_000 } = opts;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }
}
