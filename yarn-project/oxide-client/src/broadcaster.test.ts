import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it, jest } from '@jest/globals';

import { broadcastWithdrawalPayload } from './broadcaster.js';

describe('broadcastWithdrawalPayload', () => {
  it('uses the 1 KiB method for a small payload', () => {
    const broadcast1k = jest.fn();
    const broadcast16k = jest.fn();
    const broadcaster = {
      methods: {
        ['broadcast_withdrawal_payload_1k']: broadcast1k,
        ['broadcast_withdrawal_payload_16k']: broadcast16k,
      },
    };
    const contentHash = Fr.random();

    broadcastWithdrawalPayload(broadcaster as never, contentHash, 1, Buffer.from('deadbeef', 'hex'));

    expect(broadcast1k).toHaveBeenCalledWith(contentHash, 1, 4, expect.any(Array));
    expect(broadcast1k.mock.calls[0][3]).toHaveLength(34);
    expect(broadcast16k).not.toHaveBeenCalled();
  });

  it('uses the 16 KiB method after the 1 KiB limit', () => {
    const broadcast1k = jest.fn();
    const broadcast16k = jest.fn();
    const broadcaster = {
      methods: {
        ['broadcast_withdrawal_payload_1k']: broadcast1k,
        ['broadcast_withdrawal_payload_16k']: broadcast16k,
      },
    };

    broadcastWithdrawalPayload(broadcaster as never, Fr.random(), 1, Buffer.alloc(1025));

    expect(broadcast1k).not.toHaveBeenCalled();
    expect(broadcast16k.mock.calls[0][3]).toHaveLength(529);
  });
});
