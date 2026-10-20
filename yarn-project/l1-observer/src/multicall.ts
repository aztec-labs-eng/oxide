import { MULTICALL3_ADDRESS } from '@oxide/l1-contracts/sipa_sweep_operation.js';

import type { ContractFunctionParameters, PublicClient } from 'viem';

const MULTICALL_CHUNK_CALLS = 500;

export type ReadResult<T> = { status: 'success'; result: T } | { status: 'failure'; error: Error };

export async function multicallInChunks<T>(
  client: PublicClient,
  contracts: ContractFunctionParameters[],
): Promise<ReadResult<T>[]> {
  const results: ReadResult<T>[] = [];
  for (let start = 0; start < contracts.length; start += MULTICALL_CHUNK_CALLS) {
    const chunk = await client.multicall({
      contracts: contracts.slice(start, start + MULTICALL_CHUNK_CALLS),
      allowFailure: true,
      batchSize: 0,
      multicallAddress: MULTICALL3_ADDRESS,
    });
    results.push(...(chunk as ReadResult<T>[]));
  }
  return results;
}

export function resultOf<T>(read: ReadResult<T>): T {
  if (read.status === 'failure') {
    throw read.error;
  }
  return read.result;
}
