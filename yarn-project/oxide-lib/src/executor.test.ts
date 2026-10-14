import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { decodeExecutorRelayerPayload, encodeExecutorRelayerPayload } from './executor.js';
import { decodePlainRelayerPayload, encodePlainRelayerPayload } from './plain_withdrawal.js';

describe('executor relayer payload', () => {
  const payload = { tipRecipient: EthAddress.fromString('0x1111111111111111111111111111111111111111') };
  const vector = Buffer.from('00'.repeat(12) + '11'.repeat(20), 'hex');

  it('keeps the deployed plain executor ABI layout', () => {
    expect(encodeExecutorRelayerPayload(payload)).toEqual(vector);
    expect(decodeExecutorRelayerPayload(vector)).toEqual(payload);
    expect(encodePlainRelayerPayload(payload)).toEqual(vector);
    expect(decodePlainRelayerPayload(vector)).toEqual(payload);
  });

  it.each([0, 31, 33, 64])('rejects a payload of %i bytes', length => {
    expect(() => decodeExecutorRelayerPayload(Buffer.alloc(length))).toThrow(/exactly 32 bytes/);
  });

  it('rejects dirty address padding', () => {
    const dirty = Buffer.from(vector);
    dirty[0] = 1;
    expect(() => decodeExecutorRelayerPayload(dirty)).toThrow(/padding/);
  });
});
