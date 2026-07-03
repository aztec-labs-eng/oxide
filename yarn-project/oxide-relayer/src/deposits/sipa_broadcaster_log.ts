import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { FieldReader } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import { type LogResult, SiloedTag, Tag, queryAllPrivateLogsByTags } from '@aztec/stdlib/logs';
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

  static fromLog(log: LogResult): SipaBroadcastLog {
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
  /** Committed count of the tag's logs at/below the previous proven tip. Kept for store compatibility; the
   *  cursor-driven fetch below re-reads the tag history rather than skipping by offset. */
  fromLogOffset: number;
  referenceBlock?: BlockHash;
}

/**
 * Fetch SIPA broadcast logs for processing.
 *
 * `queryAllPrivateLogsByTags` drives the per-tag `afterLog` cursor loop until the tag's history is exhausted.
 * TODO(GK-785): persist a `LogCursor` per tag to resume incrementally instead of re-reading the tag history
 * on every poll.
 */
export async function fetchSipaBroadcastLogs(
  node: AztecNode,
  { sipaBroadcaster, fromBlock, provenBlock, referenceBlock }: FetchSipaBroadcastLogsParams,
): Promise<{ logs: SipaBroadcastLog[]; logOffset: number }> {
  const siloedBroadcastTag = await SiloedTag.computeFromTagAndApp(new Tag(new Fr(SIPA_BROADCAST_TAG)), sipaBroadcaster);

  const [fetched = []] = await queryAllPrivateLogsByTags(node, { tags: [siloedBroadcastTag], referenceBlock });

  const provenPrefix = fetched.filter(log => log.blockNumber <= provenBlock).length;
  const logs = fetched
    .filter(log => log.blockNumber > fromBlock)
    .sort((a, b) => a.blockNumber - b.blockNumber)
    .map(SipaBroadcastLog.fromLog);

  return { logs, logOffset: provenPrefix };
}
