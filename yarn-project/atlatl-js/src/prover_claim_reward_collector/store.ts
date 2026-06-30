import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { AztecAsyncKVStore, AztecAsyncSingleton } from '@aztec/kv-store';

export class ProverClaimStore {
  private readonly lastProcessedCheckpoint: AztecAsyncSingleton<number>;

  constructor(store: AztecAsyncKVStore) {
    this.lastProcessedCheckpoint = store.openSingleton('atlatl_prover_claim_last_processed_checkpoint');
  }

  /** Highest checkpoint whose captured range has been fully processed, or undefined if none yet. */
  async getLastProcessedCheckpoint(): Promise<CheckpointNumber | undefined> {
    const value = await this.lastProcessedCheckpoint.getAsync();
    return value === undefined ? undefined : CheckpointNumber(value);
  }

  async setLastProcessedCheckpoint(checkpoint: CheckpointNumber): Promise<void> {
    await this.lastProcessedCheckpoint.set(checkpoint);
  }
}
