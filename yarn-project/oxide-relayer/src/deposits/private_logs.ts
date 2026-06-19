import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import { SiloedTag, Tag } from '@aztec/stdlib/logs';

/** One private log as returned by the node, inferred so the tag types stay the only stdlib value import. */
export type PrivateLogRecord = Awaited<ReturnType<AztecNode['getPrivateLogsByTags']>>[number][number];

/** Block hash the node uses as a reorg guard; throws on query if the block is gone. */
export type ReferenceBlock = Parameters<AztecNode['getPrivateLogsByTags']>[2];

/**
 * The Publisher emits its creation-args log with `emit_private_log_vec_unsafe(0, ...)`, so the on-chain
 * first field is tag 0 siloed by the Publisher address. Querying by that tag returns every creation-args
 * log and nothing else (note inserts carry recipient-derived tags).
 */
export function computePublisherTag(l2Publisher: AztecAddress): Promise<SiloedTag> {
  return SiloedTag.computeFromTagAndApp(new Tag(Fr.ZERO), l2Publisher);
}

export interface FetchPublisherLogsParams {
  l2Publisher: AztecAddress;
  /** Exclusive lower bound: only logs strictly after this block are returned. */
  fromBlock: number;
  /** Inclusive upper bound. */
  toBlock: number;
  /** Head block hash; a reorg past it makes the node throw so the caller keeps its cursor. */
  referenceBlock: ReferenceBlock;
}

/**
 * Fetch the Publisher's creation-args logs landed in `(fromBlock, toBlock]`. The node indexes private
 * logs by tag across the whole chain, so we page all of them and filter by block locally.
 */
export async function fetchPublisherDepositLogs(
  node: AztecNode,
  { l2Publisher, fromBlock, toBlock, referenceBlock }: FetchPublisherLogsParams,
): Promise<PrivateLogRecord[]> {
  const tag = await computePublisherTag(l2Publisher);

  const logs: PrivateLogRecord[] = [];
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
