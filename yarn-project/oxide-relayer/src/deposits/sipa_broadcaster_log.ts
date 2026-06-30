import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { FieldReader } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import { SiloedTag, Tag, type TxScopedL2Log } from '@aztec/stdlib/logs';
import type { TxHash } from '@aztec/stdlib/tx';

import { SIPA_BROADCAST_TAG } from '@oxide/oxide-lib/oxide_constants.gen.js';

class SipaBroadcastLog {
  constructor(
    public readonly recipientHash: Fr,
    public readonly recoveryAddress: EthAddress,
    public readonly depositPool: EthAddress,
    public readonly depositFeeStore: EthAddress,
    public readonly blockNumber: number,
    public readonly txHash: TxHash,
  ) {}

  static fromLog(log: TxScopedL2Log): SipaBroadcastLog {
    const reader = new FieldReader(log.logData);
    // Skip the tag
    reader.skip(1);
    return new SipaBroadcastLog(
      reader.readField(),
      reader.readObject(EthAddress),
      reader.readObject(EthAddress),
      reader.readObject(EthAddress),
      log.blockNumber,
      log.txHash,
    );
  }
}

interface FetchSipaBroadcastLogsParams {
  sipaBroadcaster: AztecAddress;
  /** Logs at or below this block are already committed; only logs above it are returned for processing. */
  fromBlock: number;
  /** Proven tip. The returned `logOffset` counts the tag's logs at or below it — a prefix that can never reorg. */
  provenBlock: number;
  /** Committed count of the tag's logs at/below the previous proven tip; paging resumes at `floor(.. / pageSize)`. */
  fromLogOffset: number;
  referenceBlock?: BlockHash;
}

/**
 * Fetch SIPA broadcast logs for processing, resuming from a committed page offset.
 *
 * `getPrivateLogsByTags` is tag-paginated oldest-first with no block-range filter, so we skip directly to the page
 * holding the first uncommitted log instead of re-reading the whole tag history. The skipped prefix is all at/below the
 * previous proven tip, hence final; the returned `logOffset` extends that count to `provenBlock`.
 *
 * TODO(GK-785): switch to proper pagination once on Aztec v5.
 * https://linear.app/aztec-labs/issue/GK-785
 */
export async function fetchSipaBroadcastLogs(
  node: AztecNode,
  { sipaBroadcaster, fromBlock, provenBlock, fromLogOffset, referenceBlock }: FetchSipaBroadcastLogsParams,
): Promise<{ logs: SipaBroadcastLog[]; logOffset: number }> {
  const siloedBroadcastTag = await SiloedTag.computeFromTagAndApp(new Tag(new Fr(SIPA_BROADCAST_TAG)), sipaBroadcaster);

  const startPage = Math.floor(fromLogOffset / MAX_LOGS_PER_TAG);
  const fetched: TxScopedL2Log[] = [];
  for (let page = startPage; ; page++) {
    const [pageLogs = []] = await node.getPrivateLogsByTags([siloedBroadcastTag], page, referenceBlock);
    fetched.push(...pageLogs);
    if (pageLogs.length < MAX_LOGS_PER_TAG) {
      break;
    }
  }

  const provenPrefix = fetched.filter(log => log.blockNumber <= provenBlock).length;
  const logs = fetched
    .filter(log => log.blockNumber > fromBlock)
    .sort((a, b) => a.blockNumber - b.blockNumber)
    .map(SipaBroadcastLog.fromLog);

  return { logs, logOffset: startPage * MAX_LOGS_PER_TAG + provenPrefix };
}
