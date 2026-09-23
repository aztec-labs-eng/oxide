import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { describe, expect, it, jest } from '@jest/globals';

import { submit } from './l2_operations.js';

describe('submit plain withdrawal validation', () => {
  it('rejects a zero recipient before it simulates or requests a TEE signature', async () => {
    const from = await AztecAddress.random();
    const executor = EthAddress.random();
    const signer = { signTokenOperation: jest.fn() } as any;
    const wallet = { simulateTx: jest.fn() } as any;
    const zeroRecipientPayload = Buffer.alloc(64);

    await expect(
      submit({ wallet, chain: {} as any }, from, {
        contract: {} as any,
        signer,
        operations: [
          {
            kind: 'withdraw',
            from,
            executor,
            userPayload: zeroRecipientPayload,
            amount: 100n,
            proverTip: 0n,
          },
        ],
        plainWithdrawalExecutor: executor,
        fpcFundingCut: 0n,
      }),
    ).rejects.toThrow(/must not be zero/);

    expect(wallet.simulateTx).not.toHaveBeenCalled();
    expect(signer.signTokenOperation).not.toHaveBeenCalled();
  });
});
