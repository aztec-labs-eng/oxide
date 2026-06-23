import type { EthAddress } from '@aztec/aztec.js/addresses';

import { type Address, type Hex, type PublicClient, encodeFunctionData } from 'viem';

/** Minimal Multicall3 `aggregate3` fragment: one atomic batch of `(target, allowFailure, callData)` calls. */
export const Multicall3Aggregate3Abi = [
  {
    type: 'function',
    name: 'aggregate3',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'calls',
        type: 'tuple[]',
        components: [
          { name: 'target', type: 'address' },
          { name: 'allowFailure', type: 'bool' },
          { name: 'callData', type: 'bytes' },
        ],
      },
    ],
    outputs: [
      {
        name: 'returnData',
        type: 'tuple[]',
        components: [
          { name: 'success', type: 'bool' },
          { name: 'returnData', type: 'bytes' },
        ],
      },
    ],
  },
] as const;

/** One sub-call in an `aggregate3` batch. */
export interface Aggregate3Call {
  target: Address;
  /** When false, a reverting sub-call reverts the whole batch (the deploy+sweep is all-or-nothing). */
  allowFailure: boolean;
  callData: Hex;
}

/** Encode the `aggregate3(calls)` calldata for a Multicall3 batch. */
export function encodeAggregate3(calls: Aggregate3Call[]): Hex {
  return encodeFunctionData({ abi: Multicall3Aggregate3Abi, functionName: 'aggregate3', args: [calls] });
}

/** Whether an address has contract code on chain, i.e. the SIPA has already been deployed. */
export async function isContractDeployed(publicClient: PublicClient, address: EthAddress): Promise<boolean> {
  const code = await publicClient.getCode({ address: address.toString() as Address });
  return code !== undefined && code !== '0x';
}
