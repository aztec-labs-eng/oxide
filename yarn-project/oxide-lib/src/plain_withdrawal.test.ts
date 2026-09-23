import { EthAddress } from '@aztec/foundation/eth-address';

import { getUserPayloadHash } from './content_hash.js';
import {
  assertPlainWithdrawalTip,
  decodePlainWithdrawalPayload,
  encodePlainWithdrawalPayload,
} from './plain_withdrawal.js';

describe('plain withdrawal codec', () => {
  const recipient = EthAddress.fromString('0x0000000000000000000000000000000000000001');
  const fpcBeneficiary = EthAddress.fromString('0x0000000000000000000000000000000000000002');
  const noCut = { fpcBeneficiary: EthAddress.ZERO, fpcCut: 0n };

  it('uses exactly 128 bytes', () => {
    expect(encodePlainWithdrawalPayload({ recipient, relayerTip: 5n, ...noCut })).toHaveLength(128);
  });

  it('encodes the canonical payload vector', () => {
    const vectorRecipient = EthAddress.fromString('0x11223344556677889900aabbccddeeff00112233');
    const vectorBeneficiary = EthAddress.fromString('0x44556677889900aabbccddeeff00112233445566');
    const payload = encodePlainWithdrawalPayload({
      recipient: vectorRecipient,
      relayerTip: 75317531n,
      fpcBeneficiary: vectorBeneficiary,
      fpcCut: 250000000000000000n,
    });

    expect(payload.toString('hex')).toBe(
      '00000000000000000000000011223344556677889900aabbccddeeff00112233' +
        '00000000000000000000000000000000000000000000000000000000047d411b' +
        '00000000000000000000000044556677889900aabbccddeeff00112233445566' +
        '00000000000000000000000000000000000000000000000003782dace9d90000',
    );
    expect(getUserPayloadHash(payload).toString()).toBe(
      '0x00620cac0630f83ea3a7e318d2903ea2a3540d04cdb4231ea44dcb1bd879d38b',
    );
    expect(decodePlainWithdrawalPayload(payload)).toEqual({
      recipient: vectorRecipient,
      relayerTip: 75317531n,
      fpcBeneficiary: vectorBeneficiary,
      fpcCut: 250000000000000000n,
    });
  });

  it('rejects a zero recipient', () => {
    expect(() => encodePlainWithdrawalPayload({ recipient: EthAddress.ZERO, relayerTip: 5n, ...noCut })).toThrow(
      /must not be zero/,
    );
  });

  it('rejects a cut without a beneficiary', () => {
    expect(() =>
      encodePlainWithdrawalPayload({ recipient, relayerTip: 5n, fpcBeneficiary: EthAddress.ZERO, fpcCut: 1n }),
    ).toThrow(/non-zero beneficiary/);
  });

  it('accepts a zero beneficiary with a zero cut', () => {
    const payload = encodePlainWithdrawalPayload({ recipient, relayerTip: 5n, ...noCut });
    expect(decodePlainWithdrawalPayload(payload)).toEqual({ recipient, relayerTip: 5n, ...noCut });
  });

  it('rejects malformed payload lengths', () => {
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(64))).toThrow(/128/);
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(127))).toThrow(/128/);
    expect(() => decodePlainWithdrawalPayload(Buffer.alloc(129))).toThrow(/128/);
  });

  it('rejects dirty address words', () => {
    const payload = encodePlainWithdrawalPayload({ recipient, relayerTip: 5n, fpcBeneficiary, fpcCut: 1n });
    payload[0] = 1;
    expect(() => decodePlainWithdrawalPayload(payload)).toThrow(/recipient address has non-zero padding/);

    const dirtyBeneficiary = encodePlainWithdrawalPayload({ recipient, relayerTip: 5n, fpcBeneficiary, fpcCut: 1n });
    dirtyBeneficiary[64] = 1;
    expect(() => decodePlainWithdrawalPayload(dirtyBeneficiary)).toThrow(
      /FPC beneficiary address has non-zero padding/,
    );
  });

  it('rejects a zero recipient in decoded data', () => {
    const payload = Buffer.alloc(128);
    expect(() => decodePlainWithdrawalPayload(payload)).toThrow(/must not be zero/);
  });

  it('rejects a decoded cut without a beneficiary', () => {
    const payload = encodePlainWithdrawalPayload({ recipient, relayerTip: 5n, ...noCut });
    payload[127] = 1;
    expect(() => decodePlainWithdrawalPayload(payload)).toThrow(/non-zero beneficiary/);
  });

  it('accepts a tip and a cut that together equal the executor amount', () => {
    expect(() =>
      assertPlainWithdrawalTip(100n, 10n, { recipient, relayerTip: 65n, fpcBeneficiary, fpcCut: 25n }),
    ).not.toThrow();
  });

  it('rejects a tip above the executor amount', () => {
    expect(() => assertPlainWithdrawalTip(100n, 10n, { recipient, relayerTip: 91n, ...noCut })).toThrow(
      /exceeds executor amount/,
    );
  });

  it('rejects a cut above what the tip leaves', () => {
    expect(() =>
      assertPlainWithdrawalTip(100n, 10n, { recipient, relayerTip: 66n, fpcBeneficiary, fpcCut: 25n }),
    ).toThrow(/exceeds the 24 left after the relayer tip/);
  });

  it('rejects a prover tip above the amount', () => {
    expect(() => assertPlainWithdrawalTip(10n, 11n, { recipient, relayerTip: 0n, ...noCut })).toThrow(/prover tip/);
  });
});
