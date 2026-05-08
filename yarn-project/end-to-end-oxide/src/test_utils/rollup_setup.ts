// Owns the upstream Aztec environment (`EndToEndContext`) plus the helpers that touch the rollup
// directly: advancing L2 blocks, waiting for inbox messages to be consumable, and resolving the
// archive root that was committed at a given checkpoint. Built once per test suite; both the
// `BridgeFactory` and individual tests are wired against the same instance.
import { waitForProven } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { type EndToEndContext, type SetupOptions, setup } from '@aztec/end-to-end/fixtures/utils.js';
import { RollupContract } from '@aztec/ethereum/contracts';
import { BlockNumber, type CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { retryUntil } from '@aztec/foundation/retry';
import type { L2Block } from '@aztec/stdlib/block';
import { ExecutionPayload, type TxReceipt } from '@aztec/stdlib/tx';

export interface ResolvedArchive {
  checkpointNumber: CheckpointNumber;
  root: Fr;
  /** Last L2 block of the checkpoint. */
  checkpointEndBlock: L2Block;
  /**
   * Block immediately after `checkpointEndBlock`, used as the witness reference. Its
   * `lastArchive.root` equals `root`, which is what membership witnesses prove against.
   */
  witnessReferenceBlock: L2Block;
}

export interface RollupSetupCreateOptions {
  /** Forwarded to upstream `setup(numberOfAccounts, opts)`. Defaults to 2. */
  numberOfAccounts?: number;
  /** Forwarded to upstream `setup(numberOfAccounts, opts)`. Defaults to `{ startProverNode: true }`. */
  setupOptions?: SetupOptions;
}

export class RollupSetup {
  /** Pre-built handle to the rollup contract on L1. Tests use it for epoch / archive lookups. */
  readonly rollup: RollupContract;

  private constructor(public readonly context: EndToEndContext) {
    const { l1Client, l1ContractAddresses } = context.deployL1ContractsValues;
    this.rollup = new RollupContract(l1Client, l1ContractAddresses.rollupAddress.toString());
  }

  /**
   * Boots the Aztec node + L1 rollup contracts + funded accounts and prepares them for test use:
   * disables the anvil watcher's fake proving and marks pre-test blocks as proven, so the real prover
   * only has to handle the test's own blocks. Run this once per test suite.
   */
  static async create(opts: RollupSetupCreateOptions = {}): Promise<RollupSetup> {
    const ctx = await setup(opts.numberOfAccounts ?? 2, opts.setupOptions ?? { startProverNode: true });
    // The anvil watcher auto-marks blocks as proven on the rollup contract, which advances the proven
    // tip but does NOT submit a real epoch proof. Since the outbox root is only written when an actual
    // epoch proof lands, disable the watcher's fake proving so the real prover node drives the outbox.
    ctx.watcher.setIsMarkingAsProven(false);
    // Establish a clean baseline: advance past the current epoch and mark everything built so far
    // (account deployment etc.) as proven via cheat code. This prevents the real prover from trying to
    // re-prove pre-test blocks whose txs may have been evicted from the main node's mempool.
    await ctx.cheatCodes.rollup.advanceToNextEpoch();
    await ctx.cheatCodes.rollup.markAsProven();
    return new RollupSetup(ctx);
  }

  /**
   * Send `numBlocks` no-op L2 txs and wait for the archiver to advance by that many blocks.
   * Used to flush an in-progress block / inbox subtree out of the mempool so subsequent reads see it on the chain.
   */
  async advanceL2Block(numBlocks = 1): Promise<void> {
    const { aztecNode, wallet } = this.context;
    const blockNumber = await aztecNode.getBlockNumber();
    for (let i = 0; i < numBlocks; i++) {
      await wallet.sendTx(ExecutionPayload.empty(), { from: this.context.accounts[0] });
    }
    await retryUntil(async () => (await aztecNode.getBlockNumber()) >= blockNumber + numBlocks, 'archive block', 60, 1);
  }

  /**
   * Wait for the archiver to index `messageKey`, then send two no-op L2 txs so the inbox subtree
   * containing the message lands in a block and the tree advances once more. After this returns, the
   * message can be consumed by an L2 contract call.
   */
  async makeInboxMessageConsumable(messageKey: Fr): Promise<void> {
    await retryUntil(() => this.context.aztecNode.isL1ToL2MessageSynced(messageKey), 'inbox message sync', 60, 1);
    await this.advanceL2Block(2);
  }

  /**
   * Resolve the archive root the rollup committed at `checkpointNumber`, plus the block whose
   * `lastArchive` matches that root (the "witness reference block").
   * Nudges the L2 sequencer if the witness reference block doesn't exist yet
   *  — in this test env the sequencer only produces L2 blocks for pending txs
   * (waitForProven, L1 epoch advancement, and freeze do NOT create blocks), so when the proven
   * archive's checkpoint-end block is the latest L2 block we have to push one no-op tx ourselves
   * for the resolver to find a `block.number + 1` to use as the witness reference. Without this
   * nudge the resolver would spin in its retry loop until it times out. The "ensure" prefix
   * signals this side effect — pure resolution would be a `get*`.
   */
  async ensureArchiveForCheckpoint(checkpointNumber: CheckpointNumber): Promise<ResolvedArchive> {
    return await retryUntil(
      async () => {
        const root = await this.rollup.archiveAt(checkpointNumber);
        if (root.equals(Fr.ZERO)) {
          await this.advanceL2Block();
          return undefined;
        }
        const checkpointEndBlock = await this.context.aztecNode.getBlockByArchive(root);
        if (!checkpointEndBlock) {
          await this.advanceL2Block();
          return undefined;
        }
        const witnessReferenceBlock = await this.context.aztecNode.getBlock(BlockNumber(checkpointEndBlock.number + 1));
        if (!witnessReferenceBlock) {
          // Advancing L2 once so the archive root is available for witness generation.
          await this.advanceL2Block();
          return undefined;
        }
        // Reorg happened
        if (!witnessReferenceBlock.header.lastArchive.root.equals(root)) {
          throw new Error(
            `Witness reference block ${witnessReferenceBlock.hash} does not have the archive root ${root}`,
          );
        }
        return { checkpointNumber, root, checkpointEndBlock, witnessReferenceBlock };
      },
      'archive checkpoint',
      60,
      1,
    );
  }

  /**
   * Advance L1 to the epoch after `receipt`'s block and wait for the prover to publish that block's
   * proof on L1. Idempotent: returns immediately if the block is already proven.
   *
   * Used before `bridge.freeze()` so the freeze captures a proven archive that includes the
   * receipt's block — without this, an operation's anchor block won't be in the freeze archive
   * and `signWithdrawFinalization` rejects.
   */
  async waitForReceiptProven(receipt: TxReceipt): Promise<void> {
    const { aztecNode, cheatCodes } = this.context;
    const block = await aztecNode.getBlock(receipt.blockNumber!);
    if (!block) {
      throw new Error(`Could not fetch block ${receipt.blockNumber}`);
    }
    const epoch = await this.rollup.getEpochNumberForCheckpoint(block.checkpointNumber);
    await cheatCodes.rollup.advanceToEpoch(EpochNumber(epoch + 1));
    await waitForProven(aztecNode, receipt, { provenTimeout: 500 });
  }

  /** Tears down the upstream Aztec environment. */
  async teardown(): Promise<void> {
    await this.context.teardown();
  }
}
