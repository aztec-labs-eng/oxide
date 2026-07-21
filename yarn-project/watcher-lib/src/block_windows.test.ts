import { describe, expect, it } from '@jest/globals';

import { l1BlockWindows } from './block_windows.js';

describe('blockWindows', () => {
  it('splits [fromBlock, toBlock] into window-sized chunks', () => {
    const ranges = [...l1BlockWindows({ fromBlock: 10n, toBlock: 25n, window: 10n })];

    expect(ranges).toEqual([
      { fromBlock: 10n, toBlock: 19n },
      { fromBlock: 20n, toBlock: 25n },
    ]);
  });

  it('yields one chunk when the range fits within a single window', () => {
    const ranges = [...l1BlockWindows({ fromBlock: 5n, toBlock: 5n, window: 1000n })];

    expect(ranges).toEqual([{ fromBlock: 5n, toBlock: 5n }]);
  });

  it('yields nothing when fromBlock is above toBlock', () => {
    const ranges = [...l1BlockWindows({ fromBlock: 10n, toBlock: 5n, window: 10n })];

    expect(ranges).toEqual([]);
  });
});
