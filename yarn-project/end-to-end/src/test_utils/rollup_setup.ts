// Owns the upstream Aztec environment (`EndToEndContext`) plus the helpers that touch the rollup
// directly: advancing L2 blocks, waiting for inbox messages to be consumable, and resolving the
// archive root that was committed at a given checkpoint. Built once per test suite; both the
// `PortalFactory` and individual tests are wired against the same instance.
import { type InitialAccountData, generateSchnorrAccounts } from '@aztec/accounts/testing';
import type { AztecNodeService } from '@aztec/aztec-node';
import { waitForProven } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec/constants';
import {
  AUTOMINE_E2E_OPTS,
  L1_DIRECT_WRITE_ACCOUNT_INDEX,
  PIPELINING_SETUP_OPTS,
} from '@aztec/end-to-end/fixtures/fixtures.js';
import {
  type EndToEndContext,
  type SetupOptions,
  createAndSyncProverNode,
  getPrivateKeyFromIndex,
  setup,
} from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { RollupContract } from '@aztec/ethereum/contracts';
import type { ViemClient } from '@aztec/ethereum/types';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { ExecutionPayload, type TxReceipt } from '@aztec/stdlib/tx';
import { createFundedInitializerlessAccounts } from '@aztec/wallets/testing';

import { PoolContract, deployFirstProverProofSubmitter, deployPool } from '@oxide/l1-contracts';

import path from 'node:path';
import { type Hex, createWalletClient, custom, parseAbiItem, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export interface RollupSetupCreateOptions {
  /** Forwarded to upstream `setup(numberOfAccounts, opts)`. Defaults to 2. */
  numberOfAccounts?: number;
  /** Merged over the suite defaults and forwarded to upstream `setup(numberOfAccounts, opts)`. */
  setupOptions?: SetupOptions;
  /**
   * Deploy a `FirstProverProofSubmitter` bound to the suite's pool and start the prover node with its
   * proof submissions routed through the submitter, so every proof captures first-prover status in the
   * Pool.
   */
  routeProofsThroughSubmitter?: boolean;
  /**
   * Run the production pipelined sequencer (real wall-clock slots, interval-mined L1) without a
   * prover node. For suites whose subject is off-chain behavior against a realistic chain cadence —
   * e.g. the relayer suites, whose pinned gas-band measurements are calibrated under interval
   * mining. Implied by `startProverNode` / `routeProofsThroughSubmitter`.
   */
  pipelinedSequencer?: boolean;
}

export class RollupSetup {
  /** Pre-built handle to the rollup contract on L1. Tests use it for epoch / archive lookups. */
  readonly rollup: RollupContract;

  private proverNode?: AztecNodeService;

  private constructor(
    public readonly context: EndToEndContext,
    /** Genesis-funded test accounts with their secrets, for spend-metadata resolution. */
    public readonly fundedAccounts: InitialAccountData[],
    /** The suite's Pool; `PortalFactory` registers every portal on it. */
    public readonly pool: PoolContract,
  ) {
    const { l1Client, l1ContractAddresses } = context.deployL1ContractsValues;
    this.rollup = new RollupContract(l1Client, l1ContractAddresses.rollupAddress.toString());
  }

  /**
   * Boots the Aztec node + L1 rollup contracts + funded accounts and prepares them for test use:
   * marks pre-test blocks as proven, so the real prover only has to handle the test's own blocks.
   * Run this once per test suite.
   *
   * The accounts are generated here rather than by upstream `setup` so their secrets stay available
   * for spend-metadata resolution — `EndToEndContext` does not expose the data of accounts it creates.
   */
  static async create(opts: RollupSetupCreateOptions = {}): Promise<RollupSetup> {
    const fundedAccounts = await generateSchnorrAccounts(opts.numberOfAccounts ?? 2);
    const wantsRealProver = opts.routeProofsThroughSubmitter || opts.setupOptions?.startProverNode;
    const pipelined = wantsRealProver || opts.pipelinedSequencer;
    // Pipelined suites run the production sequencer at CI-budget timing (12s aztec / 4s L1 slots,
    // inboxLag 2, empty checkpoints allowed) — without it the v5 checkpoint pipeline misses its
    // slots on CI runners and nothing mines. The wide proof-submission window keeps a slow-proving
    // epoch (a suite's whole setup can land in one epoch, taking many minutes of wasm proving)
    // from expiring its window and pruning the chain.
    //
    // Everything else runs the deterministic AutomineSequencer: one L2 block per submitted tx,
    // synchronous L1 publish, no wall-clock slot waits. Epochs are settled synthetically through
    // {@link waitForReceiptProven}. Caller options override either preset.
    const setupOptions: SetupOptions = {
      ...(pipelined ? { ...PIPELINING_SETUP_OPTS, aztecProofSubmissionEpochs: 16 } : AUTOMINE_E2E_OPTS),
      ...opts.setupOptions,
    };
    if (opts.routeProofsThroughSubmitter && setupOptions.startProverNode) {
      throw new Error('routeProofsThroughSubmitter starts its own prover node; do not set startProverNode');
    }
    const ctx = await setup(0, {
      ...setupOptions,
      additionallyFundedAccounts: [...(setupOptions.additionallyFundedAccounts ?? []), ...fundedAccounts],
    });
    await createFundedInitializerlessAccounts(ctx.wallet, fundedAccounts);
    // Consumers read accounts off the context; register the ones created here.
    ctx.accounts.push(...fundedAccounts.map(a => a.address));
    // setup() hands back the sequencer publisher's L1 account (anvil #0). The tests' L1 writes race
    // the publisher's pending txs on nonces ("replacement transaction underpriced"), so re-point
    // the test-side client at the dedicated direct-write account.
    const directWriteKey = getPrivateKeyFromIndex(L1_DIRECT_WRITE_ACCOUNT_INDEX)!;
    ctx.deployL1ContractsValues.l1Client = createExtendedL1Client(
      ctx.aztecNodeConfig.l1RpcUrls,
      privateKeyToAccount(`0x${directWriteKey.toString('hex')}`),
      ctx.deployL1ContractsValues.l1Client.chain,
    );
    if (pipelined) {
      // Establish a clean baseline: advance past the current epoch and mark everything built so far
      // (account deployment etc.) as proven via cheat code. This prevents the real prover from
      // trying to re-prove pre-test blocks whose txs may have been evicted from the main node's
      // mempool.
      await ctx.cheatCodes.rollup.advanceToNextEpoch();
      await ctx.cheatCodes.rollup.markAsProven();
    } else {
      // No prover to shield from pre-test blocks; just mark them proven so a later warp across the
      // proof-submission window can't prune them.
      await ctx.cheatCodes.rollup.markAsProven();
    }
    // Right after the epoch cheats the node briefly rejects or drops txs ("Block header not
    // found" while world state catches up, "Tx dropped by P2P node" from the epoch-boundary
    // mempool eviction); a retried no-op tx absorbs those races so tests don't hit them on their
    // first operation. Persistent failure still surfaces via the retry deadline.
    await retryUntil(
      async () => {
        try {
          await ctx.wallet.sendTx(ExecutionPayload.empty(), { from: ctx.accounts[0] });
          return true;
        } catch {
          return undefined;
        }
      },
      'first post-setup tx mined',
      180,
      5,
    );
    const pool = await RollupSetup.deployPoolFor(ctx);
    const rollupSetup = new RollupSetup(ctx, fundedAccounts, pool);
    if (opts.routeProofsThroughSubmitter) {
      await rollupSetup.routeProofsThroughSubmitter();
    }
    return rollupSetup;
  }

  private static async deployPoolFor(ctx: EndToEndContext): Promise<PoolContract> {
    const l1Client = ctx.deployL1ContractsValues.l1Client;
    const address = await deployPool(
      l1Client,
      EthAddress.fromString(ctx.deployL1ContractsValues.l1ContractAddresses.rollupAddress.toString()),
      EthAddress.fromString(l1Client.account.address),
    );
    return new PoolContract(l1Client, address);
  }

  /**
   * Deploy a fresh Pool bound to this rollup (owner = the direct-write account).
   */
  deployPool(): Promise<PoolContract> {
    return RollupSetup.deployPoolFor(this.context);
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
        (await Promise.all(messageKeys.map(mk => this.context.aztecNode.getL1ToL2MessageCheckpoint(mk)))).every(
          checkpoint => checkpoint !== undefined,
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
   * Advance the rollup's proven tip past `receipt`'s block. Idempotent: returns immediately if the
   * block is already proven.
   *
   * With a prover node running, ends epochs until the prover has published an L1 proof covering the
   * block. Epochs are ended one at a time: the receipt's checkpoint may live in an epoch L1 has not
   * seen yet (so its epoch can't be read off the rollup), and warping several epochs in one jump
   * can expire an earlier epoch's proof-submission window and prune the very chain segment the
   * receipt is on.
   *
   * Under the AutomineSequencer, settles the covering epochs synthetically instead: the epoch out
   * hashes are written into the L1 Outbox (so the receipt's L2-to-L1 messages become consumable)
   * and the proven tip is advanced, with no real proof.
   *
   * Used before `portal.freeze()` so the freeze captures a proven archive that includes the
   * receipt's block — without this, an operation's anchor block won't be in the freeze archive
   * and `signWithdrawFinalization` rejects.
   */
  async waitForReceiptProven(receipt: TxReceipt): Promise<void> {
    const { aztecNode, cheatCodes } = this.context;
    const target = receipt.blockNumber!;
    // Don't end an epoch while the receipt's checkpoint is still unposted: the warp expires the
    // pending proposal and the block has to be re-proposed, stalling the proven tip for minutes.
    await retryUntil(
      async () => (await aztecNode.getBlockNumber('checkpointed')) >= target,
      'receipt checkpointed on L1',
      120,
      2,
    );
    if (!this.context.proverNode) {
      const automine = this.context.aztecNodeService.getAutomineSequencer();
      if (!automine) {
        throw new Error(
          'waitForReceiptProven needs a prover node or the AutomineSequencer; create the RollupSetup with ' +
            '`startProverNode: true` or leave the automine default in place.',
        );
      }
      await automine.prove();
      await waitForProven(aztecNode, receipt, { provenTimeout: 60 });
      return;
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      if ((await aztecNode.getBlockNumber('proven')) >= target) {
        return;
      }
      // Ending an epoch while an older epoch's proof is still in flight can expire that proof's
      // submission window and prune the chain. Every checkpoint that exists at warp time belongs
      // to an epoch the warp ends, so requiring the proven tip to cover all of them before the
      // next warp guarantees no proof is in flight then. Generous budget — a large epoch takes
      // many minutes to prove on a slow runner.
      const checkpointedAtWarp = await aztecNode.getCheckpointNumber('checkpointed');
      await cheatCodes.rollup.advanceToNextEpoch();
      await retryUntil(
        async () => (await aztecNode.getCheckpointNumber('proven')) >= checkpointedAtWarp,
        'ended epochs fully proven',
        600,
        5,
      );
    }
    await waitForProven(aztecNode, receipt, { provenTimeout: 60 });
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
    if (!this.context.proverNode) {
      throw new Error(
        'findProverSubmissionForReceipt reads real proof submissions; create the RollupSetup with ' +
          '`startProverNode: true` or `routeProofsThroughSubmitter`.',
      );
    }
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
   * Pool wrapper whose transactions are sent from `prover` (impersonated on anvil) — the Pool
   * pays prover-claim rewards to the sender and checks its proof-submission eligibility.
   */
  async poolAsProver(pool: PoolContract, prover: EthAddress): Promise<PoolContract> {
    const { cheatCodes, deployL1ContractsValues } = this.context;
    await cheatCodes.eth.startImpersonating(prover);
    await cheatCodes.eth.setBalance(prover, 10n ** 20n);
    const l1Client = deployL1ContractsValues.l1Client;
    const proverClient = createWalletClient({
      account: prover.toString(),
      chain: l1Client.chain,
      transport: custom(l1Client.transport),
    }).extend(publicActions);
    return new PoolContract(proverClient as unknown as ViemClient, pool.address);
  }

  /**
   * Deploy a `FirstProverProofSubmitter` bound to this rollup and the pool, then start the prover node
   * with `proofSubmissionTargetAddress` pointed at it.
   */
  private async routeProofsThroughSubmitter(): Promise<void> {
    if (this.context.proverNode) {
      throw new Error('Prover node already running; create the RollupSetup with `startProverNode: false`');
    }
    const submitter = await deployFirstProverProofSubmitter(
      this.context.deployL1ContractsValues.l1Client,
      EthAddress.fromString(this.rollup.address),
      this.pool.address,
    );
    const { config, dateProvider, telemetryClient, genesis, aztecNodeService, directoryToCleanup } = this.context;
    // Anvil account #2 is the prover publisher upstream `setup()` would have used; it's free since the
    // suite runs with `startProverNode: false`.
    const proverNodePrivateKey = getPrivateKeyFromIndex(2)!;
    const configOverrides = {
      dataDirectory: path.join(directoryToCleanup, 'prover-node'),
      proofSubmissionTargetAddress: submitter,
    };
    ({ proverNode: this.proverNode } = await createAndSyncProverNode(
      `0x${proverNodePrivateKey.toString('hex')}`,
      config,
      configOverrides,
      { dateProvider, p2pClientDeps: { rpcTxProviders: [aztecNodeService] }, telemetry: telemetryClient },
      { genesis },
    ));
    this.context.proverNode = this.proverNode;
  }

  /** Tears down the prover node started by `routeProofsThroughSubmitter` (if any) and the upstream
   * Aztec environment. */
  async teardown(): Promise<void> {
    await this.proverNode?.stop();
    await this.context.teardown();
  }
}
