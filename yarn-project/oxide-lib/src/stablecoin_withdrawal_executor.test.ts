import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { getUserPayloadHash } from './content_hash.js';
import {
  StablecoinWithdrawalRoute,
  assertStablecoinWithdrawalTip,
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
  const recoveryCommitment = `0x00${'ab'.repeat(31)}` as const;
  const payload = {
    recipient,
    relayerTip: 5n,
    route: StablecoinWithdrawalRoute.USDT,
    minOut: 2_497_000_000n,
    recoveryCommitment,
    daiForGas: 15n * 10n ** 18n,
  };
  const uint = (bytes: Buffer) => BigInt(`0x${bytes.toString('hex')}`);

  it('puts each field where the executor reads it', () => {
    const encoded = encodeStablecoinWithdrawalPayload(payload);

    expect(encoded).toHaveLength(101);
    expect(encoded[0]).toBe(1);
    expect(encoded.subarray(1, 21)).toEqual(recipient.toBuffer());
    expect(uint(encoded.subarray(21, 37))).toBe(15n * 10n ** 18n);
    expect(uint(encoded.subarray(37, 53))).toBe(2_497_000_000n);
    expect(`0x${encoded.subarray(53, 85).toString('hex')}`).toBe(recoveryCommitment);
    expect(uint(encoded.subarray(85, 101))).toBe(5n);
  });

  it("uses the executor's route numbers", () => {
    expect([StablecoinWithdrawalRoute.USDC, StablecoinWithdrawalRoute.USDT, StablecoinWithdrawalRoute.DAI]).toEqual([
      0, 1, 2,
    ]);
  });

  it('rejects an amount that does not fit 128 bits, which the executor would read as another amount', () => {
    const tooWide = 1n << 128n;
    for (const field of ['relayerTip', 'minOut', 'daiForGas'] as const) {
      expect(() => encodeStablecoinWithdrawalPayload({ ...payload, [field]: tooWide })).toThrow(/range/);
      expect(() => encodeStablecoinWithdrawalPayload({ ...payload, [field]: tooWide - 1n })).not.toThrow();
    }
  });

  it('rejects a zero recovery commitment', () => {
    const zero = `0x${'00'.repeat(32)}` as const;
    expect(() => encodeStablecoinWithdrawalPayload({ ...payload, recoveryCommitment: zero })).toThrow(/nonzero/);
  });

  it('rejects a recovery commitment of more than 248 bits', () => {
    const wide = `0x01${'00'.repeat(31)}` as const;
    expect(() => encodeStablecoinWithdrawalPayload({ ...payload, recoveryCommitment: wide })).toThrow(/248 bits/);
  });
});
