import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { BlockHash } from '@aztec-labs/stdlib/block';
import type { IndexedTxEffect, Tx, TxHash } from '@aztec-labs/stdlib/tx';

/** One inclusion of a broadcast tx: the L2 block that the log of the broadcast is in. */
export interface BroadcastInclusion {
  txHash: TxHash;
  l2BlockNumber: bigint;
  l2BlockHash: BlockHash;
}

/** The most answers of one kind that the reads keep. At this number they forget all the answers of that kind. */
export const MAX_KEPT_BROADCAST_READS = 256;

interface Kept<V> {
  /** The latest block that a reader saw the tx in. */
  l2BlockNumber: bigint;
  answer: Promise<V>;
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
 * `forgetThrough` and `MAX_KEPT_BROADCAST_READS` limit the memory. Correctness does not depend on them: a read of an
 * answer that is not kept asks the node.
 */
export class SharedBroadcastReads {
  private readonly txs = new Map<string, Kept<Tx | undefined>>();
  private readonly txEffects = new Map<string, Kept<IndexedTxEffect | undefined>>();

  constructor(private readonly node: Pick<AztecNode, 'getTxByHash' | 'getTxEffect'>) {}

  /** The broadcast tx, or undefined when the node does not have it. */
  getTx({ txHash, l2BlockNumber }: BroadcastInclusion): Promise<Tx | undefined> {
    return read(
      this.txs,
      txHash.toString(),
      l2BlockNumber,
      () => this.node.getTxByHash(txHash),
      tx => tx !== undefined,
    );
  }

  /**
   * The tx effect of the tx, or undefined when the node does not have it. It is the tx effect of the block
   * `l2BlockHash`, unless the node serves another inclusion of the tx at this time.
   */
  getTxEffect({ txHash, l2BlockNumber, l2BlockHash }: BroadcastInclusion): Promise<IndexedTxEffect | undefined> {
    return read(
      this.txEffects,
      `${txHash.toString()}@${l2BlockHash.toString()}`,
      l2BlockNumber,
      () => this.node.getTxEffect(txHash),
      txEffect => txEffect !== undefined && txEffect.l2BlockHash.equals(l2BlockHash),
    );
  }

  /** Forgets each answer for a block at or below `l2BlockNumber`. A syncer calls this when it moves its cursor. */
  forgetThrough(l2BlockNumber: bigint): void {
    for (const kept of [this.txs, this.txEffects]) {
      for (const [key, { l2BlockNumber: block }] of kept) {
        if (block <= l2BlockNumber) {
          kept.delete(key);
        }
      }
    }
  }
}

function read<V>(
  kept: Map<string, Kept<V>>,
  key: string,
  l2BlockNumber: bigint,
  ask: () => Promise<V>,
  keeps: (answer: V) => boolean,
): Promise<V> {
  const known = kept.get(key);
  if (known) {
    // A tx that a later block includes again stays until the cursor passes that block.
    if (l2BlockNumber > known.l2BlockNumber) {
      known.l2BlockNumber = l2BlockNumber;
    }
    return known.answer;
  }
  if (kept.size >= MAX_KEPT_BROADCAST_READS) {
    kept.clear();
  }

  const entry: Kept<V> = { l2BlockNumber, answer: (async () => await ask())() };
  kept.set(key, entry);
  const forget = () => {
    if (kept.get(key) === entry) {
      kept.delete(key);
    }
  };
  entry.answer.then(answer => keeps(answer) || forget(), forget);
  return entry.answer;
}
