import { describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import { findContractCreationBlock, isProviderCapError, scanWindows } from './log_scan.js';

const INFURA_RESULT_CAP = 'query returned more than 10000 results. Try with this block range [0x1, 0x2].';
const INFURA_RANGE_CAP = 'range 25887126 - 25897126 exceeds limit of 10000';

function fetchWithCap(maxSpan: bigint, calls: Array<[bigint, bigint]> = []) {
  return (fromBlock: bigint, toBlock: bigint): Promise<bigint[]> => {
    calls.push([fromBlock, toBlock]);
    if (toBlock - fromBlock + 1n > maxSpan) {
      return Promise.reject(new Error(INFURA_RESULT_CAP));
    }
    const logs: bigint[] = [];
    for (let b = fromBlock; b <= toBlock; b++) {
      logs.push(b);
    }
    return Promise.resolve(logs);
  };
}

async function collect<T>(gen: AsyncGenerator<{ fromBlock: bigint; toBlock: bigint; logs: T[] }>) {
  const windows: Array<[bigint, bigint]> = [];
  const logs: T[] = [];
  for await (const w of gen) {
    windows.push([w.fromBlock, w.toBlock]);
    logs.push(...w.logs);
  }
  return { windows, logs };
}

describe('isProviderCapError', () => {
  it('matches the result cap and the range cap, not a rate limit', () => {
    expect(isProviderCapError(new Error(INFURA_RESULT_CAP))).toBe(true);
    expect(isProviderCapError(new Error(INFURA_RANGE_CAP))).toBe(true);
    expect(isProviderCapError(new Error('Too Many Requests (429): rate limit exceeded'))).toBe(false);
    expect(isProviderCapError(new Error('ECONNRESET'))).toBe(false);
  });
});

describe('scanWindows', () => {
  it('walks the range in windows of the given size', async () => {
    const calls: Array<[bigint, bigint]> = [];
    const { windows, logs } = await collect(
      scanWindows({ fromBlock: 3n, toBlock: 13n, window: 5n }, fetchWithCap(100n, calls)),
    );
    expect(windows).toEqual([
      [3n, 7n],
      [8n, 12n],
      [13n, 13n],
    ]);
    expect(logs).toEqual([3n, 4n, 5n, 6n, 7n, 8n, 9n, 10n, 11n, 12n, 13n]);
  });

  it('halves the window on a provider cap and delivers every log once, in order', async () => {
    const calls: Array<[bigint, bigint]> = [];
    const { windows, logs } = await collect(
      scanWindows({ fromBlock: 0n, toBlock: 19n, window: 16n }, fetchWithCap(3n, calls)),
    );
    expect(logs).toEqual(Array.from({ length: 20 }, (_, i) => BigInt(i)));
    expect(windows.every(([lo, hi]) => hi - lo + 1n <= 3n)).toBe(true);
    expect(calls.filter(([lo, hi]) => hi - lo + 1n > 3n)).toEqual([
      [0n, 15n],
      [0n, 7n],
      [0n, 3n],
    ]);
  });

  it('propagates a cap error on a one-block window', async () => {
    await expect(collect(scanWindows({ fromBlock: 5n, toBlock: 5n, window: 4n }, fetchWithCap(0n)))).rejects.toThrow(
      /more than 10000 results/,
    );
  });

  it('propagates any other error', async () => {
    const fetch = (): Promise<never> => Promise.reject(new Error('ECONNRESET'));
    await expect(collect(scanWindows({ fromBlock: 0n, toBlock: 9n, window: 4n }, fetch))).rejects.toThrow(/ECONNRESET/);
  });

  it('rejects a non-positive window', async () => {
    await expect(collect(scanWindows({ fromBlock: 0n, toBlock: 9n, window: 0n }, fetchWithCap(9n)))).rejects.toThrow(
      /must be positive/,
    );
  });
});

describe('findContractCreationBlock', () => {
  const ADDRESS = '0x468424dae502355ea0b7555b009562e51703ddc4' as Address;
  function clientWithCodeFrom(creation: bigint, calls: bigint[] = []): Pick<PublicClient, 'getCode'> {
    return {
      getCode: ({ blockNumber }: { blockNumber?: bigint }) => {
        calls.push(blockNumber!);
        return Promise.resolve(blockNumber! >= creation ? ('0x60' as `0x${string}`) : undefined);
      },
    } as unknown as Pick<PublicClient, 'getCode'>;
  }

  it('finds the first block with code in logarithmic calls', async () => {
    const calls: bigint[] = [];
    await expect(findContractCreationBlock(clientWithCodeFrom(25_885_000n, calls), ADDRESS, 25_887_000n)).resolves.toBe(
      25_885_000n,
    );
    expect(calls.length).toBeLessThan(30);
  });

  it('handles a contract created at block 0 and at latest', async () => {
    await expect(findContractCreationBlock(clientWithCodeFrom(0n), ADDRESS, 50n)).resolves.toBe(0n);
    await expect(findContractCreationBlock(clientWithCodeFrom(50n), ADDRESS, 50n)).resolves.toBe(50n);
  });

  it('throws when the address has no code at latest', async () => {
    await expect(findContractCreationBlock(clientWithCodeFrom(51n), ADDRESS, 50n)).rejects.toThrow(
      /no code at block 50/,
    );
  });
});
