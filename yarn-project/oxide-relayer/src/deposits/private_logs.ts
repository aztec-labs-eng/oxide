import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { BlockHash } from '@aztec/stdlib/block';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import { SiloedTag, Tag, type TxScopedL2Log } from '@aztec/stdlib/logs';

/**
 * tag 0 siloed by the Publisher address.
 */
export function computePublisherTag(l2Publisher: AztecAddress): Promise<SiloedTag> {
  return SiloedTag.computeFromTagAndApp(new Tag(Fr.ZERO), l2Publisher);
}

export interface FetchPublisherLogsParams {
  l2Publisher: AztecAddress;
  fromBlock: number;
  toBlock: number;
  referenceBlock?: BlockHash;
}

/**
 * Fetch the Publisher's creation-args logs landed in `(fromBlock, toBlock]`
 */
export async function fetchPublisherDepositLogs(
  node: AztecNode,
  { l2Publisher, fromBlock, toBlock, referenceBlock }: FetchPublisherLogsParams,
): Promise<TxScopedL2Log[]> {
  const tag = await computePublisherTag(l2Publisher);

  const logs: TxScopedL2Log[] = [];
  for (let page = 0; ; page++) {
    const [pageLogs = []] = await node.getPrivateLogsByTags([tag], page, referenceBlock);
    logs.push(...pageLogs);
    if (pageLogs.length < MAX_LOGS_PER_TAG) {
      break;
    }
  }

  return logs
    .filter(log => log.blockNumber > fromBlock && log.blockNumber <= toBlock)
    .sort((a, b) => a.blockNumber - b.blockNumber);
}
