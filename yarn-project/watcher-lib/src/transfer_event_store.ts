import type { Address, Hex } from 'viem';

export interface TransferEvent {
  token: Address;
  recipient: Address;
  value: bigint;
  block: bigint;
  txHash: Hex;
  logIndex: number;
}

/**
 * Persists ERC20 Transfer events ingested from L1 so a watcher can match its own candidate addresses against them
 * locally, instead of pushing a per-candidate filter down to the RPC provider (which hits provider query limits once
 * the candidate set grows).
 */
export interface TransferEventStore {
  /** Idempotent: re-inserting an already-stored `(txHash, logIndex)` is a no-op. */
  insert(events: TransferEvent[]): Promise<void>;
  /** Recipients among `candidates` that ever received a transfer of one of `tokens`. */
  findRecipients(tokens: Address[], candidates: Address[]): Promise<Address[]>;
  /**
   * Purges rows at or above `block`. Called before rescanning a rewound reorg range, so a transfer that got reorged
   * out cannot be mistaken for a still-valid match.
   */
  deleteFromBlock(block: bigint): Promise<void>;
  /** Drops rows observed before `cutoff`. Returns the number of rows dropped. */
  pruneObservedBefore(cutoff: Date): Promise<number>;
  close(): Promise<void>;
}
