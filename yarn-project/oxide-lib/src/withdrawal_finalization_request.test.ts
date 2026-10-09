import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { encodePlainWithdrawalPayload } from './plain_withdrawal.js';
import type { WithdrawalFinalizationData } from './withdrawal_finalization_data.js';
import {
  decodeExportedFinalizationRequest,
  decodeFinalizationRequest,
  encodeFinalizationRequest,
} from './withdrawal_finalization_request.js';

function finalizationData(): WithdrawalFinalizationData {
  return {
    executor: EthAddress.fromNumber(1),
    amount: 1000n,
    proverTip: 100n,
    randomness: Fr.random(),
    signature: { sLo: new Fr((1n << 128n) - 1n), sHi: Fr.ONE, rLo: Fr.ZERO, rHi: new Fr(7) },
    userPayload: encodePlainWithdrawalPayload({ recipient: EthAddress.fromNumber(2), relayerTip: 3n }),
  };
}

describe('finalization requests', () => {
  it('preserves the finalization data and index', () => {
    const input = finalizationData();
    const request = encodeFinalizationRequest({ withdrawalIndex: 2, finalizationData: input });
    expect(decodeFinalizationRequest(request)).toEqual({ withdrawalIndex: 2, finalizationData: input });
  });

  it('rejects nonrequests, truncated requests, and trailing bytes', () => {
    const request = encodeFinalizationRequest({ withdrawalIndex: 0, finalizationData: finalizationData() });
    expect(() => decodeFinalizationRequest(Buffer.from('invalid'))).toThrow(/Not a finalization request/);
    expect(() => decodeFinalizationRequest(request.subarray(0, -1))).toThrow(/length/);
    expect(() => decodeFinalizationRequest(Buffer.concat([request, Buffer.of(0)]))).toThrow(/length/);
  });

  it('decodes an exported request and rejects invalid hex', () => {
    const input = { withdrawalIndex: 1, finalizationData: finalizationData() };
    const exported = `0x${encodeFinalizationRequest(input).toString('hex')}` as const;
    expect(decodeExportedFinalizationRequest(exported)).toEqual(input);
    expect(() => decodeExportedFinalizationRequest(`${exported}z`)).toThrow(/hex/);
  });
});
