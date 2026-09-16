import { describe, expect, it, jest } from '@jest/globals';
import {
  ContractFunctionZeroDataError,
  type Hex,
  type PublicClient,
  createPublicClient,
  encodeErrorResult,
  encodeFunctionResult,
  http,
  zeroAddress,
} from 'viem';

import { SIPAFactoryAbi } from './artifacts.js';
import { readSIPAImplementations } from './sipa_factory.js';

const FACTORY = '0x1111111111111111111111111111111111111111';
const POOL = '0x2222222222222222222222222222222222222222';
const IMPLEMENTATION = '0x3333333333333333333333333333333333333333';

function clientWithGetterError(error: { code: number; message: string; data?: Hex }) {
  const fetchFn = jest
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 1, error }))
    .mockImplementation(() =>
      Promise.resolve(
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: encodeFunctionResult({
            abi: SIPAFactoryAbi,
            functionName: 'implementationFor',
            result: IMPLEMENTATION,
          }),
        }),
      ),
    );
  const client = createPublicClient({ transport: http('https://rpc.example', { fetchFn, retryCount: 0 }) });
  return { client, fetchFn };
}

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

  it.each([undefined, '0x'] as const)('propagates a viem-wrapped internal RPC error with data %s', async data => {
    const { client, fetchFn } = clientWithGetterError({ code: -32603, message: 'upstream state unavailable', data });
    await expect(readSIPAImplementations(client, FACTORY, POOL)).rejects.toMatchObject({
      name: 'ContractFunctionExecutionError',
      cause: { name: 'ContractFunctionRevertedError', reason: 'upstream state unavailable' },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '0x'] as const)('falls back for a missing getter that reverts with data %s', async data => {
    const { client, fetchFn } = clientWithGetterError({ code: 3, message: 'execution reverted', data });
    expect(await readSIPAImplementations(client, FACTORY, POOL)).toEqual([IMPLEMENTATION, IMPLEMENTATION]);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('propagates a getter revert with error data', async () => {
    const data = encodeErrorResult({
      abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
      errorName: 'Error',
      args: ['execution reverted'],
    });
    const { client, fetchFn } = clientWithGetterError({ code: 3, message: 'execution reverted', data });
    await expect(readSIPAImplementations(client, FACTORY, POOL)).rejects.toMatchObject({
      name: 'ContractFunctionExecutionError',
      functionName: 'getImplementations',
      cause: {
        name: 'ContractFunctionRevertedError',
        raw: data,
        reason: 'execution reverted',
        data: { errorName: 'Error', args: ['execution reverted'] },
      },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
