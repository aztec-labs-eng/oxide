import { EthAddress } from '@aztec/foundation/eth-address';

import { type PublicClient, parseAbiItem } from 'viem';

const TRANSFER_EVENT = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)');

export interface ScanFundersInRangeOptions {
  client: PublicClient;
  tokens: EthAddress[];
  sipa: EthAddress;
  fromBlock: bigint;
  toBlock: bigint;
  /** Max blocks per `eth_getLogs` call. */
  blocksPerQuery: bigint;
  /** Max blocks the whole scan may cover. A wider range is a caller bug and is rejected before any RPC. */
  maxBlocks: bigint;
}

/** Distinct senders of every positive-value Transfer of `tokens` into `sipa` within `[fromBlock, toBlock]`. */
export async function scanFundersInRange({
  client,
  tokens,
  sipa,
  fromBlock,
  toBlock,
  blocksPerQuery,
  maxBlocks,
}: ScanFundersInRangeOptions): Promise<EthAddress[]> {
  if (blocksPerQuery <= 0n) {
    throw new Error('blocks per query must be positive');
  }
  if (toBlock - fromBlock >= maxBlocks) {
    throw new Error(`block range ${fromBlock}-${toBlock} exceeds the ${maxBlocks} block scan limit`);
  }
  if (tokens.length === 0 || fromBlock > toBlock) {
    return [];
  }

  const funders = new Map<string, EthAddress>();
  const tokenAddresses = tokens.map(token => token.toString());
  for (let start = fromBlock; start <= toBlock; start += blocksPerQuery) {
    const end = start + blocksPerQuery - 1n > toBlock ? toBlock : start + blocksPerQuery - 1n;
    const logs = await client.getLogs({
      address: tokenAddresses,
      event: TRANSFER_EVENT,
      args: { to: sipa.toString() },
      fromBlock: start,
      toBlock: end,
      strict: true,
    });
    for (const { args } of logs) {
      if (args.value > 0n) {
        funders.set(args.from.toLowerCase(), EthAddress.fromString(args.from));
      }
    }
  }

  return [...funders.values()];
}
