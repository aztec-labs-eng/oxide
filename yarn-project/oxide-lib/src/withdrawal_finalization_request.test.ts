import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { encodePlainWithdrawalPayload } from './plain_withdrawal.js';
import type { WithdrawalFinalizationData } from './withdrawal_finalization_data.js';
import {
  decodeFinalizationRequest,
  decodeFinalizationRequestHex,
  encodeFinalizationRequest,
} from './withdrawal_finalization_request.js';

function finalizationData(): WithdrawalFinalizationData {
  return {
    executor: EthAddress.fromNumber(1),
    amount: 1000n,
    proverTip: 100n,
    randomness: Fr.random(),
    withdrawalSignature: { sLo: new Fr((1n << 128n) - 1n), sHi: Fr.ONE, rLo: Fr.ZERO, rHi: new Fr(7) },
    userPayload: encodePlainWithdrawalPayload({ recipient: EthAddress.fromNumber(2), relayerTip: 3n }),
  };
}

describe('finalization requests', () => {
  it('preserves the finalization data', () => {
    const input = finalizationData();
    expect(decodeFinalizationRequest(encodeFinalizationRequest(input))).toEqual(input);
  });

  it('rejects nonrequests, unknown versions, truncated requests, and trailing bytes', () => {
    const request = encodeFinalizationRequest(finalizationData());
    expect(() => decodeFinalizationRequest(Buffer.from('invalid'))).toThrow(/Not a finalization request/);
    const unknownVersion = Buffer.from(request);
    unknownVersion[4] = 2;
    expect(() => decodeFinalizationRequest(unknownVersion)).toThrow(/version/);
    expect(() => decodeFinalizationRequest(request.subarray(0, -1))).toThrow(/beyond buffer length/);
    expect(() => decodeFinalizationRequest(Buffer.concat([request, Buffer.of(0)]))).toThrow(/Trailing bytes/);
  });

  it('decodes a hex request and rejects invalid hex', () => {
    const input = finalizationData();
    const hex = `0x${encodeFinalizationRequest(input).toString('hex')}` as const;
    expect(decodeFinalizationRequestHex(hex)).toEqual(input);
    expect(() => decodeFinalizationRequestHex(`${hex}z`)).toThrow(/hex/);
  });
});
