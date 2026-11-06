import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { getUserPayloadHash } from './content_hash.js';
import {
  assertPlainWithdrawalTip,
  decodePlainWithdrawalPayload,
  encodePlainWithdrawalPayload,
  plainWithdrawalNetAmount,
} from './plain_withdrawal_executor.js';

describe('plain withdrawal codec', () => {
  const recipient = EthAddress.fromString('0x0000000000000000000000000000000000000001');

  it('uses exactly 101 bytes', () => {
    expect(encodePlainWithdrawalPayload({ recipient, relayerTip: 5n })).toHaveLength(101);
  });

  it('encodes the canonical payload vector', () => {
    const vectorRecipient = EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233');
    const payload = encodePlainWithdrawalPayload({ recipient: vectorRecipient, relayerTip: 75317531n });

    expect(payload.toString('hex')).toBe(
      '0211223344556677889900aabbccddeeff00112233' + '00'.repeat(64) + '000000000000000000000000047d411b',
    );
    expect(getUserPayloadHash(payload).toString()).toBe(
      '0x007d66a5511ca19c8a005e7921310a7addff812282b91facba0bf4ce1b57a119',
    );
  });

  it('rejects a zero recipient', () => {
    expect(() => encodePlainWithdrawalPayload({ recipient: EthAddress.ZERO, relayerTip: 5n })).toThrow(
      /must not be zero/,
    );
  });

  it('rejects a relayer tip above 128 bits', () => {
    expect(() => encodePlainWithdrawalPayload({ recipient, relayerTip: 1n << 128n })).toThrow();
  });

  it('reads back the recipient and the relayer tip', () => {
    const payload = encodePlainWithdrawalPayload({ recipient, relayerTip: (1n << 128n) - 1n });
    expect(decodePlainWithdrawalPayload(payload)).toEqual({ recipient, relayerTip: (1n << 128n) - 1n });
  });

  it('rejects malformed payload lengths', () => {
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(64))).toThrow(/101/);
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(100))).toThrow(/101/);
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(102))).toThrow(/101/);
  });

  it('rejects a zero recipient in decoded data', () => {
    const payload = Buffer.alloc(101);
    expect(() => decodePlainWithdrawalPayload(payload)).toThrow(/must not be zero/);
  });

  it('accepts a tip equal to the executor amount', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, 90n, 0n)).not.toThrow();
  });

  it('rejects a tip above the executor amount', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, 91n, 0n)).toThrow(/exceeds/);
  });

  it('accepts a tip equal to the amount after the fee', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, 85n, 5n)).not.toThrow();
  });

  it('rejects a tip above the amount after the fee', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, 86n, 5n)).toThrow(/exceeds/);
  });

  it('rejects a prover tip above the amount', () => {
    expect(() => assertPlainWithdrawalTip(10n, 11n, 0n, 0n)).toThrow(/prover tip/);
  });

  it('subtracts the fee from the executor amount', () => {
    expect(plainWithdrawalNetAmount(100n, 10n, 5n)).toBe(85n);
  });

  it('rejects an executor amount that the fee takes whole', () => {
    expect(() => plainWithdrawalNetAmount(100n, 10n, 90n)).toThrow(/not above the fee/);
    expect(() => plainWithdrawalNetAmount(100n, 100n, 0n)).toThrow(/not above the fee/);
  });
});
