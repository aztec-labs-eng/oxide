import { describe, expect, it, jest } from '@jest/globals';
import type { PublicClient } from 'viem';

import { readRegistrationFee, readRegistrationMin } from './registration_controller.js';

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
});
