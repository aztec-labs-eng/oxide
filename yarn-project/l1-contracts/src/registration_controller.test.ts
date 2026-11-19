import { describe, expect, it, jest } from '@jest/globals';
import type { PublicClient } from 'viem';

import { readR1InstallGas, readRegistrationFee, readRegistrationMin } from './registration_controller.js';

describe('RegistrationController reads', () => {
  const CONTROLLER = '0xc32fd88cbd0f3908ba4756686707d5dedbd791c5';

  it('reads REGISTRATION_FEE and REGISTRATION_MIN off the controller', async () => {
    const readContract = jest.fn((request: { functionName: string }) =>
      Promise.resolve(request.functionName === 'REGISTRATION_FEE' ? 4_500_000n : 1_000_000n),
    );
    const publicClient = { readContract } as unknown as PublicClient;
    await expect(readRegistrationFee(publicClient, CONTROLLER)).resolves.toBe(4_500_000n);
    await expect(readRegistrationMin(publicClient, CONTROLLER)).resolves.toBe(1_000_000n);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: CONTROLLER, functionName: 'REGISTRATION_MIN' }),
    );
  });

  it('reads the R1 install gas limits off the controller', async () => {
    const limits: Record<string, bigint> = {
      R1_INSTALL_VERIFICATION_GAS: 50_000n,
      R1_INSTALL_CALL_GAS_BASE: 85_000n,
      R1_INSTALL_CALL_GAS_PER_WORD: 30_000n,
    };
    const readContract = jest.fn((request: { address: string; functionName: string }) =>
      Promise.resolve(limits[request.functionName]),
    );
    const publicClient = { readContract } as unknown as PublicClient;
    await expect(readR1InstallGas(publicClient, CONTROLLER)).resolves.toEqual({
      verification: 50_000n,
      callBase: 85_000n,
      callPerWord: 30_000n,
    });
    expect(readContract.mock.calls.every(([request]) => request.address === CONTROLLER)).toBe(true);
  });
});
