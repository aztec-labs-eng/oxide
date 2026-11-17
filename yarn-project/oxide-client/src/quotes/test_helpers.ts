import { type Step, adapters } from '@oxide/l1-contracts/multi_step/index.js';
import { DAI, USDC, USDS, WETH } from '@oxide/l1-contracts/multi_step/test_fixtures.js';

import { afterEach, beforeEach, jest } from '@jest/globals';
import { type Address, type PublicClient, getAddress } from 'viem';

export const ADAPTERS = {
  makerPsm: { address: testAddress('c1') },
  curve: { address: testAddress('c2') },
  uniswapV3: { address: testAddress('c3') },
  erc4626: { address: testAddress('c4') },
  portalDeposit: { address: testAddress('c5') },
  across: { address: testAddress('c6') },
  lifi: { address: testAddress('c7'), inputSettler: testAddress('d1'), inputOracle: testAddress('d2') },
  weth: { address: testAddress('c8'), weth: WETH },
  skyConverter: { address: testAddress('c9'), dai: DAI, usds: USDS },
  cctp: { address: testAddress('ca'), usdc: USDC },
};
export const STEPS = adapters({ chainId: 1n, configs: ADAPTERS });
export const RECIPIENT = testAddress('11');
export const REFUND_TO = testAddress('22');
// Solana keys, with their bytes as Solana tools print them. The recipient is the SPL token program key.
export const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOLANA_USDC_BYTES = '0xc6fa7af3bedbad3a3d65f36aabc97431b1bbe4c2d2f6e0e47ca60203452f5d61';
export const SOLANA_RECIPIENT = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const SOLANA_RECIPIENT_BYTES = '0x06ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9';

export function testAddress(byte: string): Address {
  return getAddress(`0x${byte.repeat(20)}`);
}

/** A step as plain data, so two steps compare with `toEqual`. */
export function stepData(step: Step) {
  const { adapter, fn, in: input, out, minOut } = step;
  return { adapter, fn, in: input, out, minOut, data: step.encode({ amount: 1n, recipient: RECIPIENT }) };
}

export function mockFetch() {
  let spy: jest.SpiedFunction<typeof fetch>;
  beforeEach(() => {
    spy = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  return {
    get spy() {
      return spy;
    },
    respondWith(status: number, body: unknown) {
      spy.mockResolvedValue(new Response(JSON.stringify(body), { status }));
    },
  };
}

export function fakeClient(answers: Record<string, (args: readonly unknown[]) => unknown>) {
  const reads: Read[] = [];
  const readContract = (read: Read) => {
    reads.push({ address: read.address, functionName: read.functionName, args: read.args ?? [] });
    const answer = answers[read.functionName];
    if (!answer) {
      return Promise.reject(new Error(`no answer for ${read.functionName}`));
    }
    return Promise.resolve(answer(read.args ?? []));
  };
  const multicall = ({ contracts }: { contracts: readonly Read[] }) => Promise.all(contracts.map(readContract));
  return {
    reads,
    readContract: readContract as unknown as PublicClient['readContract'],
    multicall: multicall as unknown as PublicClient['multicall'],
  };
}

type Read = { address: Address; functionName: string; args: readonly unknown[] };
