import type { Address, PublicClient } from 'viem';

export interface BlockRange {
  fromBlock: bigint;
  toBlock: bigint;
}

export interface ScannedWindow<T> extends BlockRange {
  logs: T[];
}

const PROVIDER_CAP =
  /more than \d+ results|query returned|exceeds? (the )?(limit|max)|block range|response size|too large/i;
const RATE_LIMIT = /rate limit|too many requests|429/i;

export function isProviderCapError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return PROVIDER_CAP.test(message) && !RATE_LIMIT.test(message);
}

/**
 * Walk `[fromBlock, toBlock]` in windows of at most `window` blocks. A window the provider refuses as too large
 * (range or result cap) is retried at half its span; a one-block window that still fails, and any other error,
 * propagate.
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
      if (span > 1n && isProviderCapError(err)) {
        window = span / 2n;
        continue;
      }
      throw err;
    }
    yield { fromBlock: lo, toBlock: hi, logs };
    lo = hi + 1n;
  }
}

/** The first block at which `address` has code, by bisection on `eth_getCode`; throws when it has none at `latest`. */
export async function findContractCreationBlock(
  client: Pick<PublicClient, 'getCode'>,
  address: Address,
  latest: bigint,
): Promise<bigint> {
  const hasCode = async (blockNumber: bigint): Promise<boolean> => {
    const code = await client.getCode({ address, blockNumber });
    return code !== undefined && code !== '0x';
  };
  if (!(await hasCode(latest))) {
    throw new Error(`${address} has no code at block ${latest}`);
  }
  let lo = 0n;
  let hi = latest;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await hasCode(mid)) {
      hi = mid;
    } else {
      lo = mid + 1n;
    }
  }
  return lo;
}
