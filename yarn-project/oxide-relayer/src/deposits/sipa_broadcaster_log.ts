import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { FieldReader } from '@aztec/foundation/serialize';
import type { BlockHash } from '@aztec/stdlib/block';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import { SiloedTag, Tag, type TxScopedL2Log } from '@aztec/stdlib/logs';

/**
 * tag 0 siloed by the SIPABroadcaster address.
 */
export function computeSipaBroadcasterTag(sipaBroadcaster: AztecAddress): Promise<SiloedTag> {
  return SiloedTag.computeFromTagAndApp(new Tag(Fr.ZERO), sipaBroadcaster);
}

export interface FetchSipaBroadcasterLogsParams {
  sipaBroadcaster: AztecAddress;
  /** Logs at or below this block are already committed; only logs above it are returned for processing. */
  fromBlock: number;
  /** Proven tip. The returned `logOffset` counts the tag's logs at or below it — a prefix that can never reorg. */
  provenBlock: number;
  /** Committed count of the tag's logs at/below the previous proven tip; paging resumes at `floor(.. / pageSize)`. */
  fromLogOffset: number;
  referenceBlock?: BlockHash;
}

export interface FetchSipaBroadcasterLogsResult {
  /** Logs above `fromBlock`, oldest-first. Reprocessing the unproven tail each poll is safe: upserts are idempotent. */
  logs: TxScopedL2Log[];
  /** New committed count of the tag's logs at/below `provenBlock`. Persist as the next poll's `fromLogOffset`. */
  logOffset: number;
}

/**
 * Fetch the SIPABroadcaster's broadcast logs for processing, resuming from a committed page offset.
 *
 * `getPrivateLogsByTags` is tag-paginated oldest-first with no block-range filter, so we skip directly to the page
 * holding the first uncommitted log instead of re-reading the whole tag history. The skipped prefix is all at/below the
 * previous proven tip, hence final; the returned `logOffset` extends that count to `provenBlock`.
 */
export async function fetchSipaBroadcasterDepositLogs(
  node: AztecNode,
  { sipaBroadcaster, fromBlock, provenBlock, fromLogOffset, referenceBlock }: FetchSipaBroadcasterLogsParams,
): Promise<FetchSipaBroadcasterLogsResult> {
  const tag = await computeSipaBroadcasterTag(sipaBroadcaster);

  const startPage = Math.floor(fromLogOffset / MAX_LOGS_PER_TAG);
  const fetched: TxScopedL2Log[] = [];
  for (let page = startPage; ; page++) {
    const [pageLogs = []] = await node.getPrivateLogsByTags([tag], page, referenceBlock);
    fetched.push(...pageLogs);
    if (pageLogs.length < MAX_LOGS_PER_TAG) {
      break;
    }
  }

  const provenPrefix = fetched.filter(log => log.blockNumber <= provenBlock).length;
  const logs = fetched.filter(log => log.blockNumber > fromBlock).sort((a, b) => a.blockNumber - b.blockNumber);

  return { logs, logOffset: startPage * MAX_LOGS_PER_TAG + provenPrefix };
}

/**
 * Tag `broadcast_sipa` (sipa_broadcaster_contract/src/main.nr) places at the start of the SIPA broadcast
 * log. Must match `SIPA_BROADCAST_TAG` there.
 */
export const SIPA_BROADCAST_TAG = sha256ToField([Buffer.from('depositCreationArgs')]);

/**
 * Index of the payload tag in the log's field array. Field 0 is the contract-siloed note tag; field 1
 * is the payload discriminator (mirrors the withdrawal publishing log).
 */
const TAG_INDEX = 1;

export interface SipaBroadcastPayload {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
}

/** True iff `fields` is a SIPA broadcast log emitted by the SIPABroadcaster. */
export function isSipaBroadcastLog(fields: Fr[]): boolean {
  return fields.length > TAG_INDEX && fields[TAG_INDEX].equals(SIPA_BROADCAST_TAG);
}

/** Decode the `(recipientHash, recovery, pool, feeStore)` a SIPA broadcast log carries. */
export function decodeSipaBroadcastLog(fields: Fr[]): SipaBroadcastPayload {
  if (!isSipaBroadcastLog(fields)) {
    throw new Error('log is not a SIPA broadcast log');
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
