import { describe, expect, it, jest } from '@jest/globals';
import type { PublicClient, WalletClient } from 'viem';

import { addBeneficiary, readIsBeneficiary } from './registration_controller.js';

function fakeClients(status: 'success' | 'reverted') {
  const writeContract = jest.fn((_request: unknown) => Promise.resolve('0xhash'));
  const waitForTransactionReceipt = jest.fn((_request: unknown) => Promise.resolve({ status, blockNumber: 7n }));
  const getBlockNumber = jest.fn(() => Promise.resolve(7n));
  return {
    wallet: { writeContract } as unknown as WalletClient,
    publicClient: { waitForTransactionReceipt, getBlockNumber } as unknown as PublicClient,
    writeContract,
  };
}

describe('RegistrationController beneficiaries', () => {
  const CONTROLLER = '0xc32fd88cbd0f3908ba4756686707d5dedbd791c5';
  const FUNDER = '0xddf9b46c9f6337bf6e19c3f8eea8e07b1b74d68a';

  it('reads isBeneficiary off the controller', async () => {
    const readContract = jest.fn((_request: unknown) => Promise.resolve(true));
    const publicClient = { readContract } as unknown as PublicClient;
    await expect(readIsBeneficiary(publicClient, CONTROLLER, FUNDER)).resolves.toBe(true);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: CONTROLLER, functionName: 'isBeneficiary', args: [FUNDER] }),
    );
  });

  it('writes addBeneficiary on the controller and waits for the receipt', async () => {
    const { wallet, publicClient, writeContract } = fakeClients('success');
    await addBeneficiary(wallet, publicClient, CONTROLLER, FUNDER);
    expect(writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: CONTROLLER, functionName: 'addBeneficiary', args: [FUNDER] }),
    );
  });

  it('throws when addBeneficiary reverted', async () => {
    const { wallet, publicClient } = fakeClients('reverted');
    await expect(addBeneficiary(wallet, publicClient, CONTROLLER, FUNDER)).rejects.toThrow(/reverted in block 7/);
  });
});
