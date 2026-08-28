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

import {
  MockVerifierAbi,
  MockVerifierBytecode,
  PoolContract,
  deployAccountRegistryStack,
  deployContract,
  deployFirstProverProofSubmitter,
  deployPool,
} from '@oxide/l1-contracts';

import path from 'node:path';
import { type Hex, createPublicClient, createWalletClient, custom, parseAbiItem, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { installPriceFeedStub } from './price_feed_stub.js';

/** How the suite mines L2 blocks and settles epochs. */
export type SequencerMode =
  /**
   * Deterministic AutomineSequencer: one L2 block per submitted tx, synchronous L1 publish, no wall-clock waits.
   * Epochs are settled synthetically via cheat codes; no prover node.
   */
  | 'automine'
  /**
   * Production sequencer with real wall-clock slots on an interval-mined L1. Slot times are compressed 12s aztec / 4s
   * L1 slots so suites using this setting fit CI timeouts.
   */
  | 'pipelined'
  /**
   * `pipelined` plus a real prover node, its proofs routed through a `FirstProverProofSubmitter` bound to the suite's
   * Pool so every proof records first-prover status.
   */
  | 'prover';

export interface RollupSetupCreateOptions {
  /** Forwarded to upstream `setup(numberOfAccounts, opts)`. Defaults to 2. */
  numberOfAccounts?: number;
  /**
   * Merged over the mode's preset and forwarded to upstream `setup(numberOfAccounts, opts)`. May not set
   * `startProverNode` — pick a `mode` instead.
   */
  setupOptions?: SetupOptions;
  /** Defaults to `'automine'`. */
  mode?: SequencerMode;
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
    /** The AccountRegistry backing the suite's SIPA records. */
    public readonly accountRegistry: EthAddress,
    /** The registration anchor every Pool deployed here binds to (a stand-in address; registration is not exercised). */
    public readonly registrationController: EthAddress,
    /** The SIPAFactory every Pool deployed here binds to as the sole issuer of depositing SIPAs. */
    public readonly sipaFactory: EthAddress,
    /** The chain's ETH/USD feed */
    public readonly priceFeed: EthAddress,
  ) {
    const { l1Client, l1ContractAddresses } = context.deployL1ContractsValues;
    this.rollup = new RollupContract(l1Client, l1ContractAddresses.rollupAddress.toString());
  }

  /**
   * Boots the Aztec node + L1 rollup contracts + funded accounts and prepares them for test use:
   * marks pre-test blocks as proven, so the real prover only has to handle the test's own blocks, and
   * stubs the chain's ETH/USD feed so anything that prices gas finds an answer. Run this once per test suite.
   *
   * The accounts are generated here rather than by upstream `setup` so their secrets stay available
   * for spend-metadata resolution — `EndToEndContext` does not expose the data of accounts it creates.
   */
  static async create(opts: RollupSetupCreateOptions = {}): Promise<RollupSetup> {
    const fundedAccounts = await generateSchnorrAccounts(opts.numberOfAccounts ?? 2);
    const mode = opts.mode ?? 'automine';
    const pipelined = mode !== 'automine';
    if (opts.setupOptions?.startProverNode !== undefined) {
      throw new Error("Do not set startProverNode; use `mode: 'prover'` to run with a prover node");
    }
    // The wide proof-submission window keeps a slow-proving epoch (a suite's whole setup can land in one epoch, taking
    // many minutes of wasm proving) from expiring its window and pruning the chain. Caller options override either
    // preset.
    //
    // `priorityFeeBumpPercentage: 0` keeps the L1 gas price on this anvil honest. The publisher prices each
    // transaction at the 75th percentile of the tips paid in recent blocks and adds this margin to outbid the senders
    // it sampled. It is the only sender here, so the margin compounds against its own earlier transactions: the tip
    // grows by the margin per transaction (measured: 6 gwei after 10 sends, 240 gwei after 30) until it reaches the
    // `maxGwei` cap, three orders of magnitude above the base fee. With no margin the loop has no gain and the price
    // stays at the 1 gwei priority fee that anvil suggests as its floor. Suites that assert on settlement economics
    // need this; the rest are unaffected because nothing here contends for inclusion.
    const setupOptions: SetupOptions = {
      ...(pipelined ? { ...PIPELINING_SETUP_OPTS, aztecProofSubmissionEpochs: 16 } : AUTOMINE_E2E_OPTS),
      priorityFeeBumpPercentage: 0,
      ...opts.setupOptions,
    };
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
    const { accountRegistry, sipaFactory, registrationController } =
      await RollupSetup.deployAccountRegistryStackFor(ctx);
    const pool = await RollupSetup.deployPoolFor(ctx, registrationController, sipaFactory);
    const priceFeed = await installPriceFeedStub(ctx.deployL1ContractsValues.l1Client);
    const rollupSetup = new RollupSetup(
      ctx,
      fundedAccounts,
      pool,
      accountRegistry,
      registrationController,
      sipaFactory,
      priceFeed,
    );
    if (mode === 'prover') {
      await rollupSetup.startProverWithSubmitter();
    }
    return rollupSetup;
  }

  private static async deployAccountRegistryStackFor(
    ctx: EndToEndContext,
  ): Promise<{ accountRegistry: EthAddress; sipaFactory: EthAddress; registrationController: EthAddress }> {
    const l1Client = ctx.deployL1ContractsValues.l1Client;
    const publicClient = createPublicClient({ chain: l1Client.chain, transport: custom(l1Client.transport) });
    const verifier = await deployContract(l1Client, publicClient, MockVerifierAbi, MockVerifierBytecode);
    const { accountRegistry, sipaFactory } = await deployAccountRegistryStack(
      l1Client,
      publicClient,
      verifier,
      l1Client.account.address,
      // Test-only: the deployer EOA owns the factory; production passes a cold key.
      l1Client.account.address,
    );
    // These e2e paths exercise resolution/deposit, not registration-by-deposit: the Pool authenticates SIPA callers
    // through the SIPAFactory, so no RegistrationController is deployed — the direct-write account stands in as a
    // non-zero anchor address.
    return {
      accountRegistry: EthAddress.fromString(accountRegistry),
      sipaFactory: EthAddress.fromString(sipaFactory),
      registrationController: EthAddress.fromString(l1Client.account.address),
    };
  }

  private static async deployPoolFor(
    ctx: EndToEndContext,
    registrationController: EthAddress,
    sipaFactory: EthAddress,
  ): Promise<PoolContract> {
    const l1Client = ctx.deployL1ContractsValues.l1Client;
    const address = await deployPool(
      l1Client,
      EthAddress.fromString(ctx.deployL1ContractsValues.l1ContractAddresses.rollupAddress.toString()),
      EthAddress.fromString(l1Client.account.address),
      registrationController,
      sipaFactory,
    );
    return new PoolContract(l1Client, address);
  }

  /**
   * Deploy a fresh Pool bound to this rollup (owner = the direct-write account) and to the suite's
   * RegistrationController.
   */
  deployPool(): Promise<PoolContract> {
    return RollupSetup.deployPoolFor(this.context, this.registrationController, this.sipaFactory);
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
   * Advance the rollup's proven tip past `receipt`'s block. Idempotent: returns immediately if the block is already
   * proven.
   *
   * An epoch is open while L1 time is inside it, and the prover only proves closed epochs. So with a prover node
   * running, this warps L1 time forward one epoch at a time, waiting after each warp for the prover's proof to land
   * on L1, until the receipt's block is proven. Warping several epochs in one jump could expire an unproven epoch's
   * proof-submission window, pruning the unproven chain — possibly including the receipt's block.
   *
   * Under the AutomineSequencer there is no prover: cheat codes settle the epochs synthetically, writing the epoch
   * out hashes to the L1 Outbox (so the receipt's L2-to-L1 messages become consumable) and advancing the proven tip.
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
            "`mode: 'prover'` or leave the automine default in place.",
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
      // Before warping again, wait until everything checkpointed so far is proven: those checkpoints all sit in
      // epochs this warp closed, so once they're proven no proof is left in flight for the next warp to expire.
      // Generous budget — a large epoch takes many minutes to prove on a slow runner.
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
        "findProverSubmissionForReceipt reads real proof submissions; create the RollupSetup with `mode: 'prover'`.",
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
  private async startProverWithSubmitter(): Promise<void> {
    if (this.context.proverNode) {
      throw new Error('Prover node already running');
    }
    const submitter = await deployFirstProverProofSubmitter(
      this.context.deployL1ContractsValues.l1Client,
      EthAddress.fromString(this.rollup.address),
      this.pool.address,
    );
    const { config, dateProvider, telemetryClient, genesis, aztecNodeService, directoryToCleanup } = this.context;
    // Anvil account #2 is the prover publisher upstream `setup()` would have used; it's free since
    // upstream never starts a prover node.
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

  /** Tears down the prover node started under `mode: 'prover'` (if any) and the upstream Aztec environment. */
  async teardown(): Promise<void> {
    await this.proverNode?.stop();
    await this.context.teardown();
  }
}
