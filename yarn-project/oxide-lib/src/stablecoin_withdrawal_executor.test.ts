import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { getUserPayloadHash } from './content_hash.js';
import {
  assertStablecoinWithdrawalTip,
  decodeStablecoinWithdrawalPayload,
  decodeStablecoinWithdrawalPayload,
  encodeStablecoinWithdrawalPayload,
  encodeStablecoinWithdrawalPayload,
  stablecoinWithdrawalNetAmount,
} from './stablecoin_withdrawal_executor.js';

describe('stablecoin withdrawal codec', () => {
  const recipient = EthAddress.fromString('0x0000000000000000000000000000000000000001');

  it('uses exactly 101 bytes', () => {
    expect(encodeStablecoinWithdrawalPayload({ recipient, relayerTip: 5n })).toHaveLength(101);
  });

  it('encodes the canonical payload vector', () => {
    const vectorRecipient = EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233');
    const payload = encodeStablecoinWithdrawalPayload({ recipient: vectorRecipient, relayerTip: 75317531n });

    expect(payload.toString('hex')).toBe(
      '0211223344556677889900aabbccddeeff00112233' + '00'.repeat(64) + '000000000000000000000000047d411b',
    );
    expect(getUserPayloadHash(payload).toString()).toBe(
      '0x007d66a5511ca19c8a005e7921310a7addff812282b91facba0bf4ce1b57a119',
    );
  });

  it('rejects a zero recipient', () => {
    expect(() => encodeStablecoinWithdrawalPayload({ recipient: EthAddress.ZERO, relayerTip: 5n })).toThrow(
      /must not be zero/,
    );
  });

  it('rejects a relayer tip above 128 bits', () => {
    expect(() => encodeStablecoinWithdrawalPayload({ recipient, relayerTip: 1n << 128n })).toThrow();
  });

  it('reads back the recipient and the relayer tip', () => {
    const payload = encodeStablecoinWithdrawalPayload({ recipient, relayerTip: (1n << 128n) - 1n });
    expect(decodeStablecoinWithdrawalPayload(payload)).toEqual({ recipient, relayerTip: (1n << 128n) - 1n });
  });

  it('rejects malformed payload lengths', () => {
    expect(() => decodeStablecoinWithdrawalPayload(Buffer.alloc(64))).toThrow(/101/);
    expect(() => decodeStablecoinWithdrawalPayload(Buffer.alloc(100))).toThrow(/101/);
    expect(() => decodeStablecoinWithdrawalPayload(Buffer.alloc(102))).toThrow(/101/);
  });

  it('rejects a zero recipient in decoded data', () => {
    const payload = Buffer.alloc(101);
    expect(() => decodeStablecoinWithdrawalPayload(payload)).toThrow(/must not be zero/);
  });

  it('accepts a tip equal to the executor amount', () => {
    expect(() => assertStablecoinWithdrawalTip(100n, 10n, 90n, 0n)).not.toThrow();
  });

  it('rejects a tip above the executor amount', () => {
    expect(() => assertStablecoinWithdrawalTip(100n, 10n, 91n, 0n)).toThrow(/exceeds/);
  });

  it('accepts a tip equal to the amount after the fee', () => {
    expect(() => assertStablecoinWithdrawalTip(100n, 10n, 85n, 5n)).not.toThrow();
  });

  it('rejects a tip above the amount after the fee', () => {
    expect(() => assertStablecoinWithdrawalTip(100n, 10n, 86n, 5n)).toThrow(/exceeds/);
  });

  it('rejects a prover tip above the amount', () => {
    expect(() => assertStablecoinWithdrawalTip(10n, 11n, 0n, 0n)).toThrow(/prover tip/);
  });

  it('subtracts the fee from the executor amount', () => {
    expect(stablecoinWithdrawalNetAmount(100n, 10n, 5n)).toBe(85n);
  });

  it('rejects an executor amount that the fee takes whole', () => {
    expect(() => stablecoinWithdrawalNetAmount(100n, 10n, 90n)).toThrow(/not above the fee/);
    expect(() => stablecoinWithdrawalNetAmount(100n, 100n, 0n)).toThrow(/not above the fee/);
  });
});

describe('stablecoin withdrawal codec', () => {
  const recipient = EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233');
  const outputToken = EthAddress.fromString('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
  const recoveryCommitment = `0x00${'ab'.repeat(31)}` as const;
  const payload = { recipient, relayerTip: 5n, outputToken, minOut: 2_497_000_000n, recoveryCommitment };

  it('puts each word where the executor reads it', () => {
    const encoded = encodeStablecoinWithdrawalPayload(payload);

    expect(encoded).toHaveLength(160);
    expect(encoded.subarray(12, 32)).toEqual(recipient.toBuffer());
    expect(BigInt(`0x${encoded.subarray(32, 64).toString('hex')}`)).toBe(5n);
    expect(encoded.subarray(76, 96)).toEqual(outputToken.toBuffer());
    expect(BigInt(`0x${encoded.subarray(96, 128).toString('hex')}`)).toBe(2_497_000_000n);
    expect(`0x${encoded.subarray(128, 160).toString('hex')}`).toBe(recoveryCommitment);
  });

  it('decodes what it encodes', () => {
    expect(decodeStablecoinWithdrawalPayload(encodeStablecoinWithdrawalPayload(payload))).toEqual(payload);
  });

  it('rejects a zero recovery commitment', () => {
    const zero = `0x${'00'.repeat(32)}` as const;
    expect(() => encodeStablecoinWithdrawalPayload({ ...payload, recoveryCommitment: zero })).toThrow(/nonzero/);

    const encoded = encodeStablecoinWithdrawalPayload(payload);
    encoded.fill(0, 128, 160);
    expect(() => decodeStablecoinWithdrawalPayload(encoded)).toThrow(/nonzero/);
  });

  it('rejects a recovery commitment of more than 248 bits', () => {
    const wide = `0x01${'00'.repeat(31)}` as const;
    expect(() => encodeStablecoinWithdrawalPayload({ ...payload, recoveryCommitment: wide })).toThrow(/248 bits/);

    const encoded = encodeStablecoinWithdrawalPayload(payload);
    encoded[128] = 1;
    expect(() => decodeStablecoinWithdrawalPayload(encoded)).toThrow(/248 bits/);
  });

  it('rejects a zero recipient', () => {
    expect(() => encodeStablecoinWithdrawalPayload({ ...payload, recipient: EthAddress.ZERO })).toThrow(
      /must not be zero/,
    );
  });

  it('rejects malformed payload lengths', () => {
    expect(() => decodeStablecoinWithdrawalPayload(Buffer.alloc(159))).toThrow(/160/);
    expect(() => decodeStablecoinWithdrawalPayload(Buffer.alloc(161))).toThrow(/160/);
  });

  it('rejects a dirty output token word', () => {
    const encoded = encodeStablecoinWithdrawalPayload(payload);
    encoded[64] = 1;
    expect(() => decodeStablecoinWithdrawalPayload(encoded)).toThrow(/output token address has non-zero padding/);
  });

  it('is not a DAI payload', () => {
    expect(() => decodeStablecoinWithdrawalPayload(encodeStablecoinWithdrawalPayload(payload))).toThrow(/64/);
  });
});
