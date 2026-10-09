import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { decodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import { describe, expect, it } from '@jest/globals';

import { buildPlainWithdrawal } from './plain_withdrawal_executor.js';

describe('buildPlainWithdrawal', () => {
  it('encodes the recipient and relayer tip into the user payload', async () => {
    const recipient = EthAddress.random();
    const executor = EthAddress.random();
    const operation = buildPlainWithdrawal({
      from: await AztecAddress.random(),
      executor,
      recipient,
      relayerTip: 7n,
      amount: 100n,
      proverTip: 3n,
    });
    expect(operation.executor.equals(executor)).toBe(true);
    expect(decodePlainWithdrawalPayload(operation.userPayload)).toEqual({ recipient, relayerTip: 7n });
  });

  it('rejects a zero recipient', async () => {
    const from = await AztecAddress.random();
    expect(() =>
      buildPlainWithdrawal({
        from,
        executor: EthAddress.random(),
        recipient: EthAddress.ZERO,
        relayerTip: 0n,
        amount: 100n,
        proverTip: 0n,
      }),
    ).toThrow(/must not be zero/);
  });

  it('accepts a relayer tip equal to the executor amount', async () => {
    const from = await AztecAddress.random();
    expect(() =>
      buildPlainWithdrawal({
        from,
        executor: EthAddress.random(),
        recipient: EthAddress.random(),
        relayerTip: 90n,
        amount: 100n,
        proverTip: 10n,
      }),
    ).not.toThrow();
  });

  it('rejects a relayer tip more than the executor amount', async () => {
    const from = await AztecAddress.random();
    expect(() =>
      buildPlainWithdrawal({
        from,
        executor: EthAddress.random(),
        recipient: EthAddress.random(),
        relayerTip: 91n,
        amount: 100n,
        proverTip: 10n,
      }),
    ).toThrow(/exceeds executor amount/);
  });
});
