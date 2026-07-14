// Owns the upstream Aztec environment (`EndToEndContext`) plus the helpers that touch the rollup
// directly: advancing L2 blocks, waiting for inbox messages to be consumable, and resolving the
// archive root that was committed at a given checkpoint. Built once per test suite; both the
// `PortalFactory` and individual tests are wired against the same instance.
import { waitForProven } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec/constants';
import { type EndToEndContext, type SetupOptions, setup } from '@aztec/end-to-end/fixtures/utils.js';
import { RollupContract } from '@aztec/ethereum/contracts';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { ExecutionPayload, type TxReceipt } from '@aztec/stdlib/tx';

import { type Hex, encodeAbiParameters, keccak256, parseAbiItem } from 'viem';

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
   * message can be consumed by an L2 contract call.Ø
   */
  async makeInboxMessageConsumable(...messageKeys: Fr[]): Promise<void> {
    await retryUntil(
      async () =>
        (await Promise.all(messageKeys.map(mk => this.context.aztecNode.isL1ToL2MessageSynced(mk)))).every(
          synced => synced,
        ),
      'inbox message sync',
      60,
      1,
    );
    await this.advanceL2Block(2);
  }

  /**
   * Land a fresh L2 block and drive the real prover to prove the epoch containing it, advancing the
   * rollup's proven checkpoint (and the outbox) past where it was.
   */
  async advanceAndProveEpoch(): Promise<void> {
    const { wallet } = this.context;
    const { receipt } = await wallet.sendTx(ExecutionPayload.empty(), { from: this.context.accounts[0] });
    await this.waitForReceiptProven(receipt);
  }

  /**
   * Advance L1 to the epoch after `receipt`'s block and wait for the prover to publish that block's
   * proof on L1. Idempotent: returns immediately if the block is already proven.
   *
   * Used before `portal.freeze()` so the freeze captures a proven archive that includes the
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

  /**
   * Resolve the archive root that contains `receipt`'s block. Asserts the receipt is proven, then
   * reads the archive at the receipt's checkpoint off the rollup. Returns a root that downstream L1
   * withdraw / refund helpers can pass to `resolveArchive` and the outbox witness lookup.
   */
  async getArchiveRootForReceipt(receipt: TxReceipt): Promise<Fr> {
    await this.assertReceiptProven(receipt);
    const block = await this.context.aztecNode.getBlock(receipt.blockNumber!);
    if (!block) {
      throw new Error(`Could not fetch block ${receipt.blockNumber}`);
    }
    return await this.rollup.archiveAt(block.checkpointNumber);
  }

  /**
   * Assert (synchronously, no waiting) that `receipt`'s block sits in an already-proven
   * checkpoint. Throws a helpful error if not — pointer to {@link waitForReceiptProven}.
   * Use this from L1-side helpers to fail fast when their precondition isn't met.
   */
  async assertReceiptProven(receipt: TxReceipt): Promise<void> {
    const { aztecNode } = this.context;
    const block = await aztecNode.getBlock(receipt.blockNumber!);
    if (!block) {
      throw new Error(`Could not fetch block ${receipt.blockNumber}`);
    }
    const provenCheckpoint = await this.rollup.getProvenCheckpointNumber();
    if (block.checkpointNumber > provenCheckpoint) {
      throw new Error(
        `Receipt block ${receipt.blockNumber} is in checkpoint ${block.checkpointNumber} but only checkpoint ` +
          `${provenCheckpoint} is proven. Call rollupSetup.waitForReceiptProven(receipt) first.`,
      );
    }
  }

  /**
   * Resolve a `(prover, proofLength)` pair the rollup has recorded as having submitted a proof
   * in the closed epoch containing `receipt`'s block.
   */
  async findProverSubmissionForReceipt(receipt: TxReceipt): Promise<{ prover: EthAddress; proofLength: bigint }> {
    const block = await this.context.aztecNode.getBlock(receipt.blockNumber!);
    if (!block) {
      throw new Error(`Could not fetch block ${receipt.blockNumber}`);
    }
    const epoch = await this.rollup.getEpochNumberForCheckpoint(block.checkpointNumber);

    const { l1Client } = this.context.deployL1ContractsValues;

    // Walks `L2ProofVerified` logs to find the prover address(es) that posted proofs ending in that epoch.
    const logs = await l1Client.getLogs({
      address: this.rollup.address as Hex,
      event: parseAbiItem('event L2ProofVerified(uint256 indexed checkpointNumber, address indexed proverId)'),
      fromBlock: 0n,
      toBlock: 'latest',
    });
    const candidates = new Set<string>();
    for (const log of logs) {
      const checkpointNumber = log.args.checkpointNumber;
      const proverId = log.args.proverId;
      if (checkpointNumber === undefined || proverId === undefined) {
        continue;
      }
      const endEpoch = await this.rollup.getEpochNumberForCheckpoint(CheckpointNumber(Number(checkpointNumber)));
      if (endEpoch === epoch) {
        candidates.add(proverId.toLowerCase());
      }
    }

    // Scans `getHasSubmittedProof(epoch, length, prover)` for each prover to find the length they were
    // credited with.
    for (const candidate of candidates) {
      for (let length = 1; length <= MAX_CHECKPOINTS_PER_EPOCH; length++) {
        const submitted = await this.rollup.getHasSubmittedProof(EpochNumber(epoch), length, candidate as Hex);
        if (submitted) {
          return { prover: EthAddress.fromString(candidate), proofLength: BigInt(length) };
        }
      }
    }

    throw new Error(
      `No prover submission found for epoch ${epoch}. Ensure the receipt's epoch is proven before calling this.`,
    );
  }

  /**
   * Seed a first-prover capture directly into the Pool's `$firstProver` mapping (slot 4) so `prover`
   * is the eligible claimant for messages at `checkpointNumber`.
   *
   * A real capture runs `prepareFirstProver` -> proof -> `recordFirstProver` atomically inside the
   * proof-submission tx. The bundled prover node posts `submitEpochRootProof` straight to the rollup,
   * which the test cannot wrap, so we write the capture state directly. The capture flow itself is
   * covered by Pool.firstProver.t.sol; here we only need the eligibility state for the claim release.
   *
   * TODO(aztec-packages v5): deploy FirstProverProofSubmitter and set it as the prover node's
   * `PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS` so proofs capture first-prover status for real,
   * dropping this storage write.
   */
  async seedFirstProverCapture(pool: EthAddress, checkpointNumber: bigint, prover: EthAddress): Promise<void> {
    const FIRST_PROVER_SLOT = 4n;
    const slot = BigInt(
      keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [checkpointNumber, FIRST_PROVER_SLOT])),
    );
    await this.context.cheatCodes.eth.store(pool, slot, BigInt(prover.toString()));
  }

  /** Tears down the upstream Aztec environment. */
  async teardown(): Promise<void> {
    await this.context.teardown();
  }
}
