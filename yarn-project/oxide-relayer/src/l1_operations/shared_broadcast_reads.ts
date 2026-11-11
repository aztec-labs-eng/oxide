import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { PUBLIC_CALL_REQUEST_LENGTH } from '@aztec-labs/constants';
import type { BlockHash } from '@aztec-labs/stdlib/block';
import type { IndexedTxEffect, Tx, TxHash } from '@aztec-labs/stdlib/tx';

import type { TeeTxEffect } from '@oxide/oxide-lib/tx_effect_hint.js';

/** One inclusion of a broadcast tx: the L2 block that the log of the broadcast is in. */
export interface BroadcastInclusion {
  txHash: TxHash;
  l2BlockNumber: bigint;
  l2BlockHash: BlockHash;
}

/** The part of a broadcast tx that the syncers read: its public calls. */
export type BroadcastTx = Pick<Tx, 'getPublicCallRequestsWithCalldata'>;

/** The part of a tx effect that the withdrawal check reads, and the block that has the tx effect. */
export interface BroadcastTxEffect {
  l2BlockHash: BlockHash;
  data: TeeTxEffect;
}

/**
 * The most fields that the kept answers hold. Above this number the reads forget all the answers. A kept field uses
 * about 70 bytes, so the limit is about 70 MB. The two answers for a withdrawal broadcast hold about 200 fields, so the
 * limit holds about 5,000 withdrawal broadcasts.
 */
export const MAX_KEPT_FIELDS = 1_000_000;

/** The fields that each kept answer counts for its key and its place in the reads. */
const FIELDS_OF_ONE_ANSWER = 8;

interface Kept<V> {
  /** The latest block that a reader saw the tx in. */
  l2BlockNumber: bigint;
  answer: Promise<V>;
  /** The fields that the answer counts in the limit. It is zero until the reads keep the answer. */
  fields: number;
}

/**
 * The node reads of broadcast txs that the syncers of one process share. Each worker on a Broadcaster scans the same
 * broadcasts, and scans the unproven blocks again on each poll. With these reads the node gets one fetch of a broadcast
 * tx and one read of its tx effect, for any number of workers and polls.
 *
 * It follows the read cache of the Aztec PXE (`withCache`): it keeps only an answer that cannot change. The tx hash
 * names the content of the tx. A tx can have another tx effect when a block includes it again, so the tx effect is kept
 * for one block hash, and only when the node serves the tx effect of that block. A missing answer and a failed read are
 * not kept, so the next read asks the node again. Reads that wait for one answer share one node call.
 *
 * It keeps only the part of an answer that the syncers read. For a tx that part is the public calls, without the proof
 * and the private kernel data. For a tx effect that part is what the withdrawal check reads.
 *
 * `forgetThrough` and `MAX_KEPT_FIELDS` limit the memory. Correctness does not depend on them: a read of an answer that
 * is not kept asks the node.
 */
export class SharedBroadcastReads {
  private readonly txs = new Map<string, Kept<BroadcastTx | undefined>>();
  private readonly txEffects = new Map<string, Kept<BroadcastTxEffect | undefined>>();
  /** The fields that the kept answers count. */
  private keptFields = 0;

  constructor(
    private readonly node: Pick<AztecNode, 'getTxByHash' | 'getTxEffect'>,
    private readonly maxKeptFields = MAX_KEPT_FIELDS,
  ) {}

  /** The public calls of the broadcast tx, or undefined when the node does not have the tx. */
  getTx({ txHash, l2BlockNumber }: BroadcastInclusion): Promise<BroadcastTx | undefined> {
    return this.read(
      this.txs,
      txHash.toString(),
      l2BlockNumber,
      async () => publicCallsOf(await this.node.getTxByHash(txHash)),
      tx => tx && fieldsOfTx(tx),
    );
  }

  /**
   * The tx effect of the tx, or undefined when the node does not have it. It is the tx effect of the block
   * `l2BlockHash`, unless the node serves another inclusion of the tx at this time.
   */
  getTxEffect({ txHash, l2BlockNumber, l2BlockHash }: BroadcastInclusion): Promise<BroadcastTxEffect | undefined> {
    return this.read(
      this.txEffects,
      `${txHash.toString()}@${l2BlockHash.toString()}`,
      l2BlockNumber,
      async () => checkedPartOf(await this.node.getTxEffect(txHash)),
      txEffect => (txEffect?.l2BlockHash.equals(l2BlockHash) ? fieldsOfTxEffect(txEffect) : undefined),
    );
  }

  /** Forgets each answer for a block at or below `l2BlockNumber`. A syncer calls this when it moves its cursor. */
  forgetThrough(l2BlockNumber: bigint): void {
    for (const kept of [this.txs, this.txEffects]) {
      for (const [key, entry] of kept) {
        if (entry.l2BlockNumber <= l2BlockNumber) {
          kept.delete(key);
          this.keptFields -= entry.fields;
        }
      }
    }
  }

  private forgetAll(): void {
    this.txs.clear();
    this.txEffects.clear();
    this.keptFields = 0;
  }

  /**
   * The answer for `key`: the kept answer, or the answer that `ask` gets from the node. `fieldsToKeep` gives the fields
   * of an answer to keep, or undefined for an answer that the reads do not keep.
   */
  private read<V>(
    kept: Map<string, Kept<V>>,
    key: string,
    l2BlockNumber: bigint,
    ask: () => Promise<V>,
    fieldsToKeep: (answer: V) => number | undefined,
  ): Promise<V> {
    const known = kept.get(key);
    if (known) {
      // A tx that a later block includes again stays until the cursor passes that block.
      if (l2BlockNumber > known.l2BlockNumber) {
        known.l2BlockNumber = l2BlockNumber;
      }
      return known.answer;
    }

    const entry: Kept<V> = { l2BlockNumber, fields: 0, answer: (async () => await ask())() };
    kept.set(key, entry);
    const settle = (fields: number | undefined) => {
      // The reads can forget the entry before the node answers. Then they do not keep the answer.
      if (kept.get(key) !== entry) {
        return;
      }
      if (fields === undefined) {
        kept.delete(key);
        return;
      }
      entry.fields = FIELDS_OF_ONE_ANSWER + fields;
      this.keptFields += entry.fields;
      if (this.keptFields > this.maxKeptFields) {
        this.forgetAll();
      }
    };
    entry.answer.then(fieldsToKeep).then(settle, () => settle(undefined));
    return entry.answer;
  }
}

/** The public calls of the tx. The result does not hold the tx, so the runtime can free the rest of it. */
function publicCallsOf(tx: Tx | undefined): BroadcastTx | undefined {
  if (!tx) {
    return undefined;
  }
  const publicCalls = tx.getPublicCallRequestsWithCalldata();
  return { getPublicCallRequestsWithCalldata: () => publicCalls };
}

/** The part of the tx effect that the withdrawal check reads. The result does not hold the rest of the tx effect. */
function checkedPartOf(txEffect: IndexedTxEffect | undefined): BroadcastTxEffect | undefined {
  if (!txEffect) {
    return undefined;
  }
  const { txHash, noteHashes, nullifiers, l2ToL1Msgs, privateLogs } = txEffect.data;
  return { l2BlockHash: txEffect.l2BlockHash, data: { txHash, noteHashes, nullifiers, l2ToL1Msgs, privateLogs } };
}

function fieldsOfTx(tx: BroadcastTx): number {
  return tx
    .getPublicCallRequestsWithCalldata()
    .reduce((fields, call) => fields + PUBLIC_CALL_REQUEST_LENGTH + call.calldata.length, 0);
}

function fieldsOfTxEffect({ data }: BroadcastTxEffect): number {
  const logFields = data.privateLogs.reduce((fields, log) => fields + log.fields.length, 0);
  return data.noteHashes.length + data.nullifiers.length + data.l2ToL1Msgs.length + logFields;
}
