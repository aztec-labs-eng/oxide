import type { Address, PublicClient } from 'viem';

import type { ResolverOperatorArg } from './account_metadata_registry.js';
import { AccountMetadataRegistryAbi } from './artifacts.js';

export type HistoricalResolverOperator = {
  owner: Address;
  entry: ResolverOperatorArg;
  blockNumber: bigint;
  logIndex: number;
};

/** Reads complete operator entries, including entries that later writes replaced. */
export async function readResolverOperatorHistory(
  publicClient: PublicClient,
  registry: Address,
  range: { fromBlock: bigint; toBlock: bigint },
): Promise<HistoricalResolverOperator[]> {
  const records: HistoricalResolverOperator[] = [];
  const chunkSize = 10_000n;
  for (let fromBlock = range.fromBlock; fromBlock <= range.toBlock; fromBlock += chunkSize) {
    const end = fromBlock + chunkSize - 1n;
    const logs = await publicClient.getContractEvents({
      address: registry,
      abi: AccountMetadataRegistryAbi,
      eventName: 'ResolverOperatorUpdated',
      fromBlock,
      toBlock: end < range.toBlock ? end : range.toBlock,
      strict: true,
    });
    for (const log of logs) {
      if (log.removed) {
        continue;
      }
      if (log.blockNumber === null || log.logIndex === null) {
        throw new Error('Resolver operator history contains an unmined event');
      }
      records.push({
        owner: log.args.resolverOperator,
        entry: log.args.entry,
        blockNumber: log.blockNumber,
        logIndex: log.logIndex,
      });
    }
  }
  return records.sort((a, b) =>
    a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : a.logIndex - b.logIndex,
  );
}
