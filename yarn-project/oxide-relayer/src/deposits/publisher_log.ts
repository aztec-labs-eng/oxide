import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { FieldReader } from '@aztec/foundation/serialize';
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

/**
 * Tag `publish_resolution` (publisher_contract/src/main.nr) places at the start of the published
 * creation-args log. Must match `CREATION_ARGS_PUBLISHING_TAG` there.
 */
export const DEPOSIT_CREATION_ARGS_TAG = sha256ToField([Buffer.from('depositCreationArgs')]);

/**
 * Index of the payload tag in the log's field array. Field 0 is the contract-siloed note tag; field 1
 * is the payload discriminator (mirrors the withdrawal publishing log).
 */
const TAG_INDEX = 1;

export interface DepositCreationArgs {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
}

/** True iff `fields` is a creation-args log emitted by the Publisher. */
export function isDepositCreationLog(fields: Fr[]): boolean {
  return fields.length > TAG_INDEX && fields[TAG_INDEX].equals(DEPOSIT_CREATION_ARGS_TAG);
}

/** Decode the `(recipientHash, recovery, pool, feeStore)` a creation-args log carries. */
export function decodeDepositCreationLog(fields: Fr[]): DepositCreationArgs {
  if (!isDepositCreationLog(fields)) {
    throw new Error('log is not a deposit creation-args log');
  }
  const reader = new FieldReader(fields);
  reader.skip(TAG_INDEX + 1);
  return {
    recipientHash: reader.readField(),
    recoveryAddress: reader.readObject(EthAddress),
    depositPool: reader.readObject(EthAddress),
    depositFeeStore: reader.readObject(EthAddress),
  };
}
