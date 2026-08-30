import { EthAddress } from '@aztec/foundation/eth-address';

import {
  assertPlainWithdrawalTip,
  decodePlainWithdrawalPayload,
  encodePlainWithdrawalPayload,
} from './plain_withdrawal.js';

describe('plain withdrawal codec', () => {
  const recipient = EthAddress.fromString('0x0000000000000000000000000000000000000001');

  it('uses exactly 64 bytes', () => {
    expect(encodePlainWithdrawalPayload({ recipient, relayerTip: 5n })).toHaveLength(64);
  });

  it('rejects a zero recipient', () => {
    expect(() => encodePlainWithdrawalPayload({ recipient: EthAddress.ZERO, relayerTip: 5n })).toThrow(
      /must not be zero/,
    );
  });

  it('rejects malformed payload lengths', () => {
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(63))).toThrow(/64/);
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(65))).toThrow(/64/);
  });

  it('rejects dirty address words', () => {
    const payload = encodePlainWithdrawalPayload({ recipient, relayerTip: 5n });
    payload[0] = 1;
    expect(() => decodePlainWithdrawalPayload(payload)).toThrow(/padding/);
  });

  it('rejects a zero recipient in decoded data', () => {
    const payload = Buffer.alloc(64);
    expect(() => decodePlainWithdrawalPayload(payload)).toThrow(/must not be zero/);
  });

  it('accepts a tip equal to the executor amount', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, 65n, 25n, false)).not.toThrow();
  });

  it('rejects a tip above the executor amount', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, 66n, 25n, false)).toThrow(/exceeds/);
  });

  it('uses a zero cut while frozen', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, 90n, 25n, true)).not.toThrow();
  });

  it('rejects a prover tip above the amount', () => {
    expect(() => assertPlainWithdrawalTip(10n, 11n, 0n, 1n, false)).toThrow(/prover tip/);
  });
});
