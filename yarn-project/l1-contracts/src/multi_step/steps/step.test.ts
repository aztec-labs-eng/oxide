import { describe, expect, test } from '@jest/globals';
import { decodeFunctionData } from 'viem';

import { MakerPsmAdapterAbi } from '../../artifacts.js';
import { ETH, coreSteps } from './step.js';

describe('coreSteps', () => {
  const adapter = '0x9000000000000000000000000000000000000001';
  const token = '0x1000000000000000000000000000000000000001';
  const recipient = '0x1111111111111111111111111111111111111111';
  const core = coreSteps(adapter);
  /** Any generated adapter ABI includes the `CoreAdapter` functions. */
  const anyAdapterAbi = MakerPsmAdapterAbi;

  test('transfer takes and pays the token, and encodes the token, the amount and the recipient', () => {
    const step = core.transfer({ token });
    expect([step.adapter, step.in, step.out, step.minOut]).toEqual([adapter, token, token, undefined]);
    expect(decodeFunctionData({ abi: anyAdapterAbi, data: step.encode({ amount: 7n, recipient }) })).toEqual({
      functionName: 'erc20Transfer',
      args: [token, 7n, recipient],
    });
  });

  test('transferEth encodes the ethTransfer signature that the adapter ABI decodes', () => {
    const step = core.transferEth();
    expect(decodeFunctionData({ abi: anyAdapterAbi, data: step.encode({ amount: 7n, recipient }) })).toEqual({
      functionName: 'ethTransfer',
      args: [7n, recipient],
    });
  });

  test('transfer refuses ETH', () => {
    expect(() => core.transfer({ token: ETH })).toThrow(/use transferEth\(\)/);
  });
});
