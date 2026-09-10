import { describe, expect, it, jest } from '@jest/globals';
import { ContractFunctionZeroDataError, type PublicClient, zeroAddress } from 'viem';

import { readSIPAImplementations } from './sipa_factory.js';

const FACTORY = '0x1111111111111111111111111111111111111111';
const POOL = '0x2222222222222222222222222222222222222222';
const IMPLEMENTATION = '0x3333333333333333333333333333333333333333';

describe('SIPA implementation discovery', () => {
  it('returns every configured intent and filters unset entries', async () => {
    const readContract = jest.fn(() => Promise.resolve([zeroAddress, POOL, IMPLEMENTATION]));
    expect(await readSIPAImplementations({ readContract } as unknown as PublicClient, FACTORY, POOL)).toEqual([
      POOL,
      IMPLEMENTATION,
    ]);
    expect(readContract).toHaveBeenCalledTimes(1);
  });

  it('falls back to the original two intent pointers on a legacy factory', async () => {
    const readContract = jest.fn(({ functionName, args }: { functionName: string; args: unknown[] }) => {
      if (functionName === 'getImplementations') {
        return Promise.reject(new ContractFunctionZeroDataError({ functionName }));
      }
      return Promise.resolve(args[1] === 1 ? IMPLEMENTATION : zeroAddress);
    });
    expect(await readSIPAImplementations({ readContract } as unknown as PublicClient, FACTORY, POOL)).toEqual([
      IMPLEMENTATION,
    ]);
    expect(readContract).toHaveBeenCalledTimes(3);
  });

  it('propagates RPC failures instead of assuming a legacy factory', async () => {
    const readContract = jest.fn(() => Promise.reject(new Error('RPC unavailable')));
    await expect(readSIPAImplementations({ readContract } as unknown as PublicClient, FACTORY, POOL)).rejects.toThrow(
      'RPC unavailable',
    );
    expect(readContract).toHaveBeenCalledTimes(1);
  });
});
