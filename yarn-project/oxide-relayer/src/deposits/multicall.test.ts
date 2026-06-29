import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';
import type { Address } from 'viem';

import { encodeAggregate3, isContractDeployed } from './multicall.js';

describe('encodeAggregate3', () => {
  it('encodes the canonical aggregate3 selector', () => {
    const data = encodeAggregate3([
      { target: EthAddress.random().toString() as Address, allowFailure: false, callData: '0x1234' },
    ]);
    // aggregate3((address,bool,bytes)[]) selector.
    expect(data.startsWith('0x82ad56cb')).toBe(true);
  });
});

describe('isContractDeployed', () => {
  it('is false for an empty account', async () => {
    const client = { getCode: jest.fn(() => Promise.resolve(undefined)) } as any;
    await expect(isContractDeployed(client, EthAddress.random())).resolves.toBe(false);
  });

  it('is false for 0x code', async () => {
    const client = { getCode: jest.fn(() => Promise.resolve('0x')) } as any;
    await expect(isContractDeployed(client, EthAddress.random())).resolves.toBe(false);
  });

  it('is true when code is present', async () => {
    const client = { getCode: jest.fn(() => Promise.resolve('0x6001600101')) } as any;
    await expect(isContractDeployed(client, EthAddress.random())).resolves.toBe(true);
  });
});
