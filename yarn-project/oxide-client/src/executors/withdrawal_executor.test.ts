import { EthAddress } from '@aztec-labs/aztec.js/addresses';

import { describe, expect, it } from '@jest/globals';

import { readWithdrawalFee } from './withdrawal_executor.js';

describe('readWithdrawalFee', () => {
  it("reads the executor's FEE", async () => {
    const executor = EthAddress.random();
    const reads: unknown[] = [];
    const client = {
      readContract: (args: unknown) => {
        reads.push(args);
        return Promise.resolve(5n);
      },
    };
    await expect(readWithdrawalFee(client as never, executor)).resolves.toBe(5n);
    expect(reads).toEqual([expect.objectContaining({ address: executor.toString(), functionName: 'FEE' })]);
  });
});
