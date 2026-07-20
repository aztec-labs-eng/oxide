import { describe, expect, it, jest } from '@jest/globals';
import type { PublicClient } from 'viem';

import { scanLogsInWindows } from './log_scan.js';

function fakeClient(onCall: (params: { fromBlock: bigint; toBlock: bigint }) => unknown[]): PublicClient {
  return {
    getContractEvents: jest.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      Promise.resolve(onCall({ fromBlock, toBlock })),
    ),
  } as unknown as PublicClient;
}

describe('scanLogsInWindows', () => {
  it('splits [fromBlock, toBlock] into window-sized chunks', async () => {
    const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
    const client = fakeClient(range => {
      ranges.push(range);
      return [];
    });

    await scanLogsInWindows(
      client,
      { address: '0xabc', abi: [], eventName: 'Transfer', fromBlock: 10n, toBlock: 25n, window: 10n },
      () => {},
    );

    expect(ranges).toEqual([
      { fromBlock: 10n, toBlock: 19n },
      { fromBlock: 20n, toBlock: 25n },
    ]);
  });

  it('does one chunk when the range fits within a single window', async () => {
    const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
    const client = fakeClient(range => {
      ranges.push(range);
      return [];
    });

    await scanLogsInWindows(
      client,
      { address: '0xabc', abi: [], eventName: 'Transfer', fromBlock: 5n, toBlock: 5n, window: 1000n },
      () => {},
    );

    expect(ranges).toEqual([{ fromBlock: 5n, toBlock: 5n }]);
  });

  it('does not call the client when fromBlock is above toBlock', async () => {
    const client = fakeClient(() => []);

    await scanLogsInWindows(
      client,
      { address: '0xabc', abi: [], eventName: 'Transfer', fromBlock: 10n, toBlock: 5n, window: 10n },
      () => {},
    );

    expect(client.getContractEvents).not.toHaveBeenCalled();
  });

  it('passes args through to every chunk and forwards each chunk logs to onLogs', async () => {
    const client = fakeClient(({ fromBlock }) => [{ block: fromBlock }]);
    const seen: unknown[] = [];

    await scanLogsInWindows<{ block: bigint }>(
      client,
      {
        address: '0xabc',
        abi: [],
        eventName: 'Transfer',
        args: { to: ['0x1'] },
        fromBlock: 0n,
        toBlock: 2n,
        window: 1n,
      },
      logs => {
        seen.push(...logs);
      },
    );

    expect(seen).toEqual([{ block: 0n }, { block: 1n }, { block: 2n }]);
    expect(client.getContractEvents).toHaveBeenCalledWith(expect.objectContaining({ args: { to: ['0x1'] } }));
  });
});
