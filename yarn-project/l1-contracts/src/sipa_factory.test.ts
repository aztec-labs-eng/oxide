import { describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  type Hex,
  createPublicClient,
  encodeErrorResult,
  encodeFunctionData,
  encodeFunctionResult,
  http,
  multicall3Abi,
  zeroAddress,
} from 'viem';
import { mainnet } from 'viem/chains';

import { SIPAFactoryAbi } from './artifacts.js';
import { readSIPAImplementations } from './sipa_factory.js';

const FACTORY = '0x1111111111111111111111111111111111111111';
const POOL = '0x2222222222222222222222222222222222222222';
const DEPOSIT = '0x3333333333333333333333333333333333333333';
const REGISTRATION = '0x4444444444444444444444444444444444444444';
const METADATA = '0x5555555555555555555555555555555555555555';

function clientWithGetterResponse(
  response: { result: Hex } | { error: { code: number; message: string; data?: Hex } },
  registration: Address = REGISTRATION,
) {
  const fetchFn = jest.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ jsonrpc: '2.0', id: 1, ...response }));
  for (const implementation of [DEPOSIT, registration] as const) {
    fetchFn.mockResolvedValueOnce(
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: encodeFunctionResult({
          abi: SIPAFactoryAbi,
          functionName: 'implementationFor',
          result: implementation,
        }),
      }),
    );
  }
  const client = createPublicClient({ transport: http('https://rpc.example', { fetchFn, retryCount: 0 }) });
  return { client, fetchFn };
}

function expectDiscoveryCalls(fetchFn: jest.MockedFunction<typeof fetch>, legacy = false) {
  const data = [encodeFunctionData({ abi: SIPAFactoryAbi, functionName: 'getImplementations', args: [POOL] })];
  if (legacy) {
    for (const intent of [1, 2]) {
      data.push(encodeFunctionData({ abi: SIPAFactoryAbi, functionName: 'implementationFor', args: [POOL, intent] }));
    }
  }
  expect(fetchFn.mock.calls.map(([, options]) => JSON.parse(options!.body as string))).toEqual(
    data.map(data => expect.objectContaining({ method: 'eth_call', params: [{ to: FACTORY, data }, 'latest'] })),
  );
}

describe('SIPA implementation discovery', () => {
  it('falls back on an empty getter revert with multicall batching enabled', async () => {
    const fetchFn = jest.fn<typeof fetch>();
    for (const result of [
      [{ success: false, returnData: '0x' as Hex }],
      [DEPOSIT, REGISTRATION].map(implementation => ({
        success: true,
        returnData: encodeFunctionResult({
          abi: SIPAFactoryAbi,
          functionName: 'implementationFor',
          result: implementation as Address,
        }),
      })),
    ]) {
      fetchFn.mockResolvedValueOnce(
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }),
        }),
      );
    }
    const client = createPublicClient({
      chain: mainnet,
      batch: { multicall: true },
      transport: http('https://rpc.example', { fetchFn, retryCount: 0 }),
    });

    expect(await readSIPAImplementations(client, FACTORY, POOL)).toEqual([DEPOSIT, REGISTRATION]);
    const batches = [
      [encodeFunctionData({ abi: SIPAFactoryAbi, functionName: 'getImplementations', args: [POOL] })],
      [1, 2].map(intent =>
        encodeFunctionData({ abi: SIPAFactoryAbi, functionName: 'implementationFor', args: [POOL, intent] }),
      ),
    ];
    expect(fetchFn.mock.calls.map(([, options]) => JSON.parse(options!.body as string))).toEqual(
      batches.map(batch =>
        expect.objectContaining({
          method: 'eth_call',
          params: [
            {
              to: mainnet.contracts.multicall3.address,
              data: encodeFunctionData({
                abi: multicall3Abi,
                functionName: 'aggregate3',
                args: [batch.map(callData => ({ target: FACTORY, allowFailure: true, callData }) as const)],
              }),
            },
            'latest',
          ],
        }),
      ),
    );
  });

  it('returns every configured intent and filters unset entries', async () => {
    const { client, fetchFn } = clientWithGetterResponse({
      result: encodeFunctionResult({
        abi: SIPAFactoryAbi,
        functionName: 'getImplementations',
        result: [DEPOSIT, zeroAddress, REGISTRATION, METADATA],
      }),
    });
    expect(await readSIPAImplementations(client, FACTORY, POOL)).toEqual([DEPOSIT, REGISTRATION, METADATA]);
    expectDiscoveryCalls(fetchFn);
  });

  it('falls back on a zero-data getter response and filters unset legacy entries', async () => {
    const { client, fetchFn } = clientWithGetterResponse({ result: '0x' }, zeroAddress);
    expect(await readSIPAImplementations(client, FACTORY, POOL)).toEqual([DEPOSIT]);
    expectDiscoveryCalls(fetchFn, true);
  });

  it.each([undefined, '0x'] as const)('propagates a viem-wrapped internal RPC error with data %s', async data => {
    const { client, fetchFn } = clientWithGetterResponse({
      error: { code: -32603, message: 'upstream state unavailable', data },
    });
    await expect(readSIPAImplementations(client, FACTORY, POOL)).rejects.toMatchObject({
      name: 'ContractFunctionExecutionError',
      cause: { name: 'ContractFunctionRevertedError', reason: 'upstream state unavailable' },
    });
    expectDiscoveryCalls(fetchFn);
  });

  it.each([undefined, '0x'] as const)('falls back for a missing getter that reverts with data %s', async data => {
    const { client, fetchFn } = clientWithGetterResponse({ error: { code: 3, message: 'execution reverted', data } });
    expect(await readSIPAImplementations(client, FACTORY, POOL)).toEqual([DEPOSIT, REGISTRATION]);
    expectDiscoveryCalls(fetchFn, true);
  });

  it('propagates a getter revert with error data', async () => {
    const data = encodeErrorResult({
      abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'message', type: 'string' }] }],
      errorName: 'Error',
      args: ['execution reverted'],
    });
    const { client, fetchFn } = clientWithGetterResponse({ error: { code: 3, message: 'execution reverted', data } });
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
    expectDiscoveryCalls(fetchFn);
  });
});
