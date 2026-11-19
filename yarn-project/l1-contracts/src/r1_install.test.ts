import { describe, expect, it, jest } from '@jest/globals';
import type { PublicClient } from 'viem';

import { readR1InstallGas } from './r1_install.js';

describe('readR1InstallGas', () => {
  const REGISTRATION_SIPA = '0xc32fd88cbd0f3908ba4756686707d5dedbd791c5';

  it('reads the R1 install gas limits off the registration SIPA', async () => {
    const limits: Record<string, bigint> = {
      R1_INSTALL_VERIFICATION_GAS: 50_000n,
      R1_INSTALL_CALL_GAS_BASE: 85_000n,
      R1_INSTALL_CALL_GAS_PER_WORD: 30_000n,
    };
    const readContract = jest.fn((request: { address: string; functionName: string }) =>
      Promise.resolve(limits[request.functionName]),
    );
    const publicClient = { readContract } as unknown as PublicClient;
    await expect(readR1InstallGas(publicClient, REGISTRATION_SIPA)).resolves.toEqual({
      verification: 50_000n,
      callBase: 85_000n,
      callPerWord: 30_000n,
    });
    expect(readContract.mock.calls.every(([request]) => request.address === REGISTRATION_SIPA)).toBe(true);
  });
});
