import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';

import { describe, expect, it } from '@jest/globals';
import { keccak256, toHex, zeroAddress } from 'viem';

import { type CallPayload, buildCallPayload, decodeCallPayload, encodeCallPayload } from './call_payload.js';
import { buildCallWithdrawal } from './call_withdrawal.js';

const PAYLOAD: CallPayload = {
  target: '0x83F20F44975D03b1b09e64809B757c47f942BEeA',
  callData: '0x6e553f65',
  maxSpend: 998n,
  permit2: zeroAddress,
  relayerTip: 2n,
  fallbackRelayerTip: 1n,
  fallbackRecipientCommitment: keccak256(toHex('fallback')),
  postFreezeFallbackRecipient: '0x000000000000000000000000000000000000bEEF',
  deadline: 1_900_000_000n,
  minGas: 500_000n,
  outputChecks: [
    {
      token: '0x83F20F44975D03b1b09e64809B757c47f942BEeA',
      account: '0x000000000000000000000000000000000000bEEF',
      minDelta: 900n,
      query: '0x',
    },
  ],
};

describe('call payload', () => {
  it('round-trips through the struct encoding', () => {
    expect(decodeCallPayload(encodeCallPayload(PAYLOAD))).toEqual(PAYLOAD);
    const withPermit2AndQuery: CallPayload = {
      ...PAYLOAD,
      permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      outputChecks: [{ ...PAYLOAD.outputChecks[0], query: '0x93c52062' }],
    };
    expect(decodeCallPayload(encodeCallPayload(withPermit2AndQuery))).toEqual(withPermit2AndQuery);
  });

  it('hashes the encoded payload with the truncated sha256 that the portal checks', () => {
    const { userPayload, userPayloadHash } = buildCallPayload(PAYLOAD, 1000n);

    expect(userPayloadHash).toEqual(sha256ToField([userPayload]));
  });

  it('refuses payloads that the executor cannot fall back with, or cannot run', () => {
    expect(() => buildCallPayload({ ...PAYLOAD, maxSpend: 999n }, 1000n)).toThrow('maxSpend');
    expect(() => buildCallPayload({ ...PAYLOAD, fallbackRelayerTip: 3n }, 1000n)).toThrow('fallback tip');
    expect(() => buildCallPayload({ ...PAYLOAD, fallbackRecipientCommitment: toHex(0, { size: 32 }) }, 1000n)).toThrow(
      'commitment',
    );
    expect(() => buildCallPayload({ ...PAYLOAD, outputChecks: [] }, 1000n)).toThrow('output checks');
    expect(() =>
      buildCallPayload(
        { ...PAYLOAD, outputChecks: [{ ...PAYLOAD.outputChecks[0], token: zeroAddress, query: '0x01' }] },
        1000n,
      ),
    ).toThrow('query');
  });
});

describe('buildCallWithdrawal', () => {
  it('commits the withdrawal to the executor and the payload', async () => {
    const executor = EthAddress.random();
    const from = await AztecAddress.random();

    const { operation, userPayloadHash } = buildCallWithdrawal({
      from,
      executor,
      payload: PAYLOAD,
      amount: 1010n,
      proverTip: 10n,
    });

    expect(operation.kind).toBe('withdraw');
    expect(operation.executor.equals(executor)).toBe(true);
    expect(decodeCallPayload(`0x${operation.userPayload.toString('hex')}`)).toEqual(PAYLOAD);
    expect(userPayloadHash).toEqual(sha256ToField([operation.userPayload]));
  });

  it('checks the payload against the amount after the prover tip', async () => {
    expect(() =>
      buildCallWithdrawal({
        from: AztecAddress.ZERO,
        executor: EthAddress.random(),
        payload: PAYLOAD,
        amount: 1000n,
        proverTip: 10n,
      }),
    ).toThrow('maxSpend');
    await Promise.resolve();
  });
});
