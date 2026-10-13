import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';

import { describe, expect, it } from '@jest/globals';
import { withdrawalBroadcastUserPayload } from '@oxide/l1-contracts/oxide_portal.js';
import { L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { keccak256, toHex } from 'viem';

import { type CallPayload, buildCallPayload, decodeCallPayload, encodeCallPayload } from './call_payload.js';
import { buildCallWithdrawal } from './call_withdrawal.js';

const PAYLOAD: CallPayload = {
  target: '0x83F20F44975D03b1b09e64809B757c47f942BEeA',
  callData: '0x6e553f65',
  maxSpend: 998n,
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
    },
  ],
};

describe('call payload', () => {
  it('round-trips through the struct encoding', () => {
    expect(decodeCallPayload(encodeCallPayload(PAYLOAD))).toEqual(PAYLOAD);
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
  });
});

describe('buildCallWithdrawal', () => {
  it('commits the withdrawal to the executor and the payload', async () => {
    const executor = EthAddress.random();
    const from = await AztecAddress.random();

    const portal = EthAddress.random();
    const { operation, userPayloadHash, release } = buildCallWithdrawal({
      from,
      executor,
      portal,
      asset: EthAddress.random(),
      payload: PAYLOAD,
      amount: 1015n,
      proverTip: 10n,
      fpcFundingCut: 5n,
    });

    expect(operation.kind).toBe('withdraw');
    expect(operation.executor.equals(executor)).toBe(true);
    expect(decodeCallPayload(`0x${operation.userPayload.toString('hex')}`)).toEqual(PAYLOAD);
    expect(userPayloadHash).toEqual(sha256ToField([operation.userPayload]));
    expect(release.target.equals(portal)).toBe(true);
    expect(release.condition).toEqual(L1OperationCondition.messageInOutbox());
    expect(withdrawalBroadcastUserPayload(`0x${release.calldata.toString('hex')}`)).toBe(
      `0x${operation.userPayload.toString('hex')}`,
    );
  });

  it('checks the payload against the amount after the prover tip and the funding cut', async () => {
    expect(() =>
      buildCallWithdrawal({
        from: AztecAddress.ZERO,
        executor: EthAddress.random(),
        portal: EthAddress.random(),
        asset: EthAddress.random(),
        payload: PAYLOAD,
        amount: 1010n,
        proverTip: 10n,
        fpcFundingCut: 5n,
      }),
    ).toThrow('maxSpend');
    await Promise.resolve();
  });
});
