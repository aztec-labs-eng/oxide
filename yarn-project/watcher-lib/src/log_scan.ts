export interface BlockRange {
  fromBlock: bigint;
  toBlock: bigint;
}

export interface ScannedWindow<T> extends BlockRange {
  logs: T[];
}

const RATE_LIMIT = /rate limit|request rate|too many requests|\b429\b/i;
const TOO_MANY_REQUESTS_STATUS = 429;

/**
 * True when the provider refused the query for its rate. The L1 transport replaces the thrown error, so this predicate
 * reads the whole `cause` chain.
 *
 * Each step gives the HTTP status, the JSON-RPC code, and the text that the provider wrote. A viem error puts that text
 * in `details` and builds its own `message` from the request URL and the request body, which hold digits that this
 * pattern must not read.
 */
function isRateLimitError(err: unknown): boolean {
  const texts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const { details, status, code } = current as { details?: unknown; status?: unknown; code?: unknown };
    if (status === TOO_MANY_REQUESTS_STATUS || code === TOO_MANY_REQUESTS_STATUS) {
      return true;
    }
    texts.push(typeof details === 'string' && details !== '' ? details : current.message);
    current = current.cause;
  }
  if (texts.length === 0) {
    texts.push(String(err));
  }
  return texts.some(t => RATE_LIMIT.test(t));
}

/**
 * Walk `[fromBlock, toBlock]` in windows of at most `window` blocks. A failed window is retried at half its span,
 * because providers word their range and result caps differently. A one-block window that still fails propagates, and
 * so does a rate limit, because a smaller window does not answer one.
 */
export async function* scanWindows<T>(
  range: BlockRange & { window: bigint },
  fetch: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>,
): AsyncGenerator<ScannedWindow<T>> {
  if (range.window <= 0n) {
    throw new Error('log scan window must be positive');
  }
  let window = range.window;
  let lo = range.fromBlock;
  while (lo <= range.toBlock) {
    const hi = lo + window - 1n > range.toBlock ? range.toBlock : lo + window - 1n;
    let logs: T[];
    try {
      logs = await fetch(lo, hi);
    } catch (err: unknown) {
      const span = hi - lo + 1n;
      if (span > 1n && !isRateLimitError(err)) {
        window = span / 2n;
        continue;
      }
      throw err;
    }
    yield { fromBlock: lo, toBlock: hi, logs };
    lo = hi + 1n;
  }
}
