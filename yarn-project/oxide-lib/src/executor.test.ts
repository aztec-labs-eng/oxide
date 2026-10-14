import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { decodeExecutorRelayerPayload, encodeExecutorRelayerPayload, withdrawalExecutionAmount } from './executor.js';

describe('executor relayer payload', () => {
  const payload = { tipRecipient: EthAddress.fromString('0x1111111111111111111111111111111111111111') };
  const vector = Buffer.from('00'.repeat(12) + '11'.repeat(20), 'hex');

  it('encodes the tip recipient as one ABI-encoded address word', () => {
    expect(encodeExecutorRelayerPayload(payload)).toEqual(vector);
    expect(decodeExecutorRelayerPayload(vector)).toEqual(payload);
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

describe('withdrawal execution amount', () => {
  it('subtracts the prover tip from the amount', () => {
    expect(withdrawalExecutionAmount(100n, 10n)).toBe(90n);
    expect(withdrawalExecutionAmount(100n, 100n)).toBe(0n);
  });

  it('rejects a prover tip above the amount', () => {
    expect(() => withdrawalExecutionAmount(10n, 11n)).toThrow(/prover tip/);
  });
});
