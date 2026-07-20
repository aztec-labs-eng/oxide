import { describe, expect, it, jest } from '@jest/globals';

import { scanLogsInWindows } from './log_scan.js';

describe('scanLogsInWindows', () => {
  it('splits [fromBlock, toBlock] into window-sized chunks', async () => {
    const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];

    await scanLogsInWindows({ fromBlock: 10n, toBlock: 25n, window: 10n }, (fromBlock, toBlock) => {
      ranges.push({ fromBlock, toBlock });
    });

    expect(ranges).toEqual([
      { fromBlock: 10n, toBlock: 19n },
      { fromBlock: 20n, toBlock: 25n },
    ]);
  });

  it('does one chunk when the range fits within a single window', async () => {
    const ranges: Array<{ fromBlock: bigint; toBlock: bigint }> = [];

    await scanLogsInWindows({ fromBlock: 5n, toBlock: 5n, window: 1000n }, (fromBlock, toBlock) => {
      ranges.push({ fromBlock, toBlock });
    });

    expect(ranges).toEqual([{ fromBlock: 5n, toBlock: 5n }]);
  });

  it('does not scan when fromBlock is above toBlock', async () => {
    const scan = jest.fn<() => void>();

    await scanLogsInWindows({ fromBlock: 10n, toBlock: 5n, window: 10n }, scan);

    expect(scan).not.toHaveBeenCalled();
  });
});
