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

export function testAddress(byte: string): Address {
  return getAddress(`0x${byte.repeat(20)}`);
}

/** A step as plain data, with its call encoded for a fixed flow, so two steps compare with `toEqual`. */
export function stepData(step: Step) {
  const { adapter, fn, in: input, out, minOut } = step;
  return { adapter, fn, in: input, out, minOut, data: step.encode({ amount: 1n, recipient: RECIPIENT }) };
}

/** Spies on `fetch` for each test of the file. `respondWith` answers every call with `status` and `body`. */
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

/** A client whose reads answer from `answers`, by function name. It records every read in `reads`. */
export function fakeClient(answers: Record<string, (args: readonly unknown[]) => unknown>) {
  const reads: Read[] = [];
  const readContract = (p: Read) => {
    reads.push({ address: p.address, functionName: p.functionName, args: p.args ?? [] });
    const answer = answers[p.functionName];
    if (!answer) {
      return Promise.reject(new Error(`no answer for ${p.functionName}`));
    }
    return Promise.resolve(answer(p.args ?? []));
  };
  return { reads, readContract: readContract as unknown as PublicClient['readContract'] };
}

type Read = { address: Address; functionName: string; args: readonly unknown[] };
