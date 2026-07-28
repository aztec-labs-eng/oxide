import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { FieldReader } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import { type LogResult, SiloedTag, Tag, queryAllPrivateLogsByTags } from '@aztec/stdlib/logs';
import type { TxHash } from '@aztec/stdlib/tx';

import { SIPA_BROADCAST_TAG } from '@oxide/oxide-lib/oxide_constants.gen.js';

class SipaBroadcastLog {
  constructor(
    public readonly recipientCommitment: Fr,
    public readonly recoveryAddress: EthAddress,
    public readonly depositPool: EthAddress,
    public readonly depositFeeStore: EthAddress,
    public readonly resweepable: boolean,
    public readonly blockNumber: number,
    public readonly txHash: TxHash,
    /** 0-based index of this log within its tx, across all the tx's logs. Stable identifier component. */
    public readonly logIndexWithinTx: number,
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
      reader.readBoolean(),
      log.blockNumber,
      log.txHash,
      log.logIndexWithinTx,
    );
  }
}

interface FetchSipaBroadcastLogsParams {
  sipaBroadcaster: AztecAddress;
  /** Last fully processed block. */
  fromBlock: number;
  /** Last block to process, inclusive. */
  toBlock: number;
  referenceBlock: BlockHash;
}

export async function fetchSipaBroadcastLogs(
  node: AztecNode,
  { sipaBroadcaster, fromBlock, toBlock, referenceBlock }: FetchSipaBroadcastLogsParams,
): Promise<SipaBroadcastLog[]> {
  const siloedBroadcastTag = await SiloedTag.computeFromTagAndApp(new Tag(new Fr(SIPA_BROADCAST_TAG)), sipaBroadcaster);

  const [logs = []] = await queryAllPrivateLogsByTags(node, {
    tags: [siloedBroadcastTag],
    fromBlock: BlockNumber(fromBlock + 1),
    toBlock: BlockNumber(toBlock + 1),
    referenceBlock,
  });
  return logs.map(SipaBroadcastLog.fromLog);
}
