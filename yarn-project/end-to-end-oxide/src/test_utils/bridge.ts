// A single bridge instance: one set of L1 contracts (TestERC20 + TEEPortal +
// FrozenNotes/FrozenMessage escape-door verifiers), one
// L2 `AssertedTokenContract`, and one TEE signer. Token operations delegate to `@oxide/oxide-client/operations`
// so the production wire-up (reset_note_index, strict-mode capsule, BatchCall layout) is what's tested.
import { InitialAccountData } from '@aztec/accounts/testing';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import { InboxContract } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash, type TxReceipt } from '@aztec/stdlib/tx';

import type { TEEPortalContract } from '@oxide/l1-contracts';
import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import type { BridgeContext, TeeSigner } from '@oxide/oxide-lib/types.js';

import type { GetContractReturnType } from 'viem';

import { AssertedTokenContract } from '../../artifacts/AssertedToken.js';
import { TestERC20Abi } from '../../artifacts/l1_artifacts.js';
import type { DeployedBridgeL1Contracts } from './bridge_factory.js';
import { buildInboxSiblingPath } from './inbox_sibling_path.js';
import type { RollupSetup } from './rollup_setup.js';

/**
 * Build the `(nullified) => SpendMetadata` callback the bridge ops + helpers expect. Looks the
 * note's owner up in `initialFundedAccounts` and delegates to oxide-client's `buildSpendMetadata`
 * with the nullification effect's `creationTxHash`. Bound to a fixed account list so tests just
 * pass the resolver around without re-doing the lookup boilerplate per call site.
 */
export function makeSpendMetadataResolver(initialFundedAccounts: InitialAccountData[]): SpendMetadataResolver {
  return async nullified => {
    const entry = initialFundedAccounts.find(a => a.address.equals(nullified.owner));
    if (!entry) {
      throw new Error(`No initialFundedAccounts entry for owner ${nullified.owner}`);
    }
    return await buildSpendMetadata({
      secret: entry.secret,
      salt: entry.salt,
      signingKey: entry.signingKey,
      creationTxHash: nullified.creationTxHash,
    });
  };
}

export interface FreezeResult {
  /** Checkpoint at which the portal froze; used to look up the matching archive on the rollup. */
  checkpointNumber: CheckpointNumber;
  /** Archive root the portal captured at freeze time; the escape-door proof must verify against this. */
  archiveRoot: Fr;
}

/**
 * A single bridge instance produced by `BridgeFactory.deployBridge(...)`. Bound to one set of L1 contracts
 * (TestERC20 + TEEPortal + FrozenNotes/FrozenMessage escape-door verifiers), one L2 `AssertedTokenContract`,
 * and one TEE signer; uses the supplied `RollupSetup` for shared rollup/accounts/wallet/aztecNode access.
 */
export class Bridge {
  readonly predicateAddress: EthAddress;
  readonly frozenNotesEscapeDoorVerifierAddress: EthAddress;
  readonly frozenMessageEscapeDoorVerifierAddress: EthAddress;
  readonly unprocessedMessageEscapeDoorVerifierAddress: EthAddress;
  readonly portal: TEEPortalContract;
  readonly token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
  readonly resolveSpendMetadata: SpendMetadataResolver;
  /**
   * Buffer of operations staged by {@link claimOps}/{@link transferOps}/{@link withdrawOps},
   * to be flushed in one tx by {@link submit}. The buffer is per-bridge so a single test can
   * mix calls without a per-batch builder object — call `submit` to drain it.
   */
  private pendingOperations: l2Ops.Operation[] = [];

  constructor(
    private readonly rollupSetup: RollupSetup,
    l1Contracts: DeployedBridgeL1Contracts,
    /** Deployed L2 token contract bound to the L1 portal. */
    public readonly contract: AssertedTokenContract,
    /** Bridge identity bound at signer construction time. */
    public readonly bridgeContext: BridgeContext,
    /** TEE signer paired with the bridge, already registered on L1 and consumed on L2. */
    public readonly signer: TeeSigner,
    /** Aztec address that deployed the L2 contract and consumed the TEE registration. */
    public readonly deployer: AztecAddress,
  ) {
    this.predicateAddress = l1Contracts.predicateAddress;
    this.frozenNotesEscapeDoorVerifierAddress = l1Contracts.frozenNotesEscapeDoorVerifierAddress;
    this.frozenMessageEscapeDoorVerifierAddress = l1Contracts.frozenMessageEscapeDoorVerifierAddress;
    this.unprocessedMessageEscapeDoorVerifierAddress = l1Contracts.unprocessedMessageEscapeDoorVerifierAddress;
    this.portal = l1Contracts.portal;
    this.token = l1Contracts.token;
    this.resolveSpendMetadata = makeSpendMetadataResolver(rollupSetup.context.initialFundedAccounts);
  }

  /**
   * L1 deposit: lock `amount` of underlying ERC20 in the portal, addressed (via stealth recipient
   * hash) to `recipient`. Delegates to `oxide-client::l1Ops.deposit`.
   */
  async deposit(recipient: AztecAddress, amount: bigint, sharedSecret: Fr = Fr.random()): Promise<l1Ops.DepositResult> {
    return await l1Ops.deposit(this.portal, { recipient, amount, sharedSecret }, { waitForReceipt: true });
  }

  /** L2 claim of an L1 -> L2 deposit message. Delegates to `oxide-client::l2Ops.submit`. */
  async claim(
    recipient: AztecAddress,
    amount: bigint,
    sharedSecret: Fr,
    messageLeafIndex: bigint,
    messageKey: Fr,
  ): Promise<TxReceipt> {
    const { receipt } = await this.claimOps(recipient, amount, sharedSecret, messageLeafIndex, messageKey).submit(
      recipient,
    );
    return receipt;
  }

  /** L2 -> L2 transfer. Delegates to `oxide-client::l2Ops.submit`. */
  async transfer(from: AztecAddress, to: AztecAddress, amount: bigint): Promise<TxReceipt> {
    const { receipt } = await this.transferOps(from, to, amount).submit(from);
    return receipt;
  }

  /**
   * L2 -> L1 withdraw initiation: burns notes on L2 and emits the L2 -> L1 exit message. The L1
   * finalize step is `completeWithdraw` (normal) or `completeFrozenWithdraw` (after a freeze).
   * Delegates to `oxide-client::l2Ops.submit`.
   */
  async withdraw(from: AztecAddress, l1Recipient: EthAddress, amount: bigint): Promise<l1Ops.WithdrawInitiation> {
    return await this.withdrawOps(from, l1Recipient, amount).submit(from);
  }

  // ---------- batch builder: stage ops, then flush with `submit` ----------

  /** Stage an L1 -> L2 deposit claim onto the pending-ops buffer. Send with {@link submit}. */
  claimOps(recipient: AztecAddress, amount: bigint, sharedSecret: Fr, messageLeafIndex: bigint, messageKey: Fr): this {
    this.pendingOperations.push({ kind: 'claim', recipient, amount, sharedSecret, messageLeafIndex, messageKey });
    return this;
  }

  /** Stage an L2 -> L2 transfer onto the pending-ops buffer. Send with {@link submit}. */
  transferOps(from: AztecAddress, to: AztecAddress, amount: bigint): this {
    this.pendingOperations.push({ kind: 'transfer', from, to, amount });
    return this;
  }

  /** Stage an L2 -> L1 withdraw initiation onto the pending-ops buffer. Send with {@link submit}. */
  withdrawOps(from: AztecAddress, l1Recipient: EthAddress, amount: bigint): this {
    this.pendingOperations.push({ kind: 'withdraw', from, l1Recipient, amount });
    return this;
  }

  /**
   * Send everything staged via {@link claimOps}/{@link transferOps}/{@link withdrawOps} as a
   * single tx from `from`, then clear the buffer. Throws if the buffer is empty. The buffer is
   * cleared *before* awaiting the send so a failure doesn't leave stale state that a retry would
   * accidentally double-submit; re-stage explicitly if you want to retry.
   */
  async submit(from: AztecAddress): Promise<l2Ops.SubmitResult> {
    if (this.pendingOperations.length === 0) {
      throw new Error('Bridge.submit: no operations staged - call claimOps/transferOps/withdrawOps first');
    }
    const operations = this.pendingOperations;
    this.pendingOperations = [];
    return await l2Ops.submit(this.subCtx(), from, {
      contract: this.contract,
      signer: this.signer,
      operations,
      resolveSpendMetadata: this.resolveSpendMetadata,
    });
  }

  /**
   * L1 finalize for the normal (non-frozen) withdraw path: fetches the L2 -> L1 outbox witness,
   * signs the exit finalization, and submits TEEPortal.withdraw.
   * Caller MUST have already run `rollupSetup.waitForReceiptProven(initiation.receipt)` so the withdraw block's archive
   * is committed on L1 — otherwise the outbox witness lookup spins until it times out.
   */
  async completeWithdraw(initiation: l1Ops.WithdrawInitiation, l1Recipient: EthAddress, amount: bigint): Promise<void> {
    const { aztecNode } = this.rollupSetup.context;

    // The outbox membership witness l1Ops.withdraw looks up is only available once the burn
    // epoch is proven. Fail fast here rather than letting the witness lookup return undefined.
    await this.rollupSetup.assertReceiptProven(initiation.receipt);

    const withdrawBlock = await aztecNode.getBlock(initiation.receipt.blockNumber!);
    if (!withdrawBlock) {
      throw new Error(`Could not fetch withdraw block ${initiation.receipt.blockNumber}`);
    }
    await this.rollupSetup.ensureArchiveForBlock(withdrawBlock.number);
    const archiveRoot = await this.rollupSetup.rollup.archiveAt(withdrawBlock.checkpointNumber);

    await l1Ops.withdraw(this.l1Ctx(), { initiation, archiveRoot, l1Recipient, amount }, { waitForReceipt: true });
  }

  /**
   * L1 finalize for the normal withdraw path, when the caller only has the burn tx hash. Reads
   * the published-withdrawal log out of the burn tx on L2, looks up the archive containing the
   * burn checkpoint, and submits TEEPortal.withdraw via `l1Ops.withdrawPublished`. Same on-chain
   * effect as `completeWithdraw` but exercises the path a third-party finalizer would use.
   */
  async completeWithdrawPublished(burnTxHash: TxHash): Promise<void> {
    const { aztecNode } = this.rollupSetup.context;
    const burnReceipt = await aztecNode.getTxReceipt(burnTxHash);
    await this.rollupSetup.assertReceiptProven(burnReceipt);

    const burnBlock = await aztecNode.getBlock(burnReceipt.blockNumber!);
    if (!burnBlock) {
      throw new Error(`Could not fetch burn block ${burnReceipt.blockNumber}`);
    }
    await this.rollupSetup.ensureArchiveForBlock(burnBlock.number);
    const archiveRoot = await this.rollupSetup.rollup.archiveAt(burnBlock.checkpointNumber);

    await l1Ops.withdrawPublished(this.l1Ctx(), { txHash: burnTxHash, archiveRoot }, { waitForReceipt: true });
  }

  /**
   * Freeze the L1 portal: subsequent deposits/claims revert and an escape-door withdrawal becomes the
   * only way out. Returns the freeze archive root the portal captured.
   */
  async freeze(): Promise<Fr> {
    await this.portal.freeze({ waitForReceipt: true });
    return await this.getFrozenArchiveRoot();
  }

  /** Read the frozen archive root from the portal. */
  async getFrozenArchiveRoot(): Promise<Fr> {
    const root = await this.portal.getFreezeArchive();
    if (root.equals(Fr.ZERO)) {
      throw new Error('Bridge not frozen');
    }
    return root;
  }

  /**
   * Read the frozen archive from the portal as a full `ArchiveRef` — it's the rollup's current
   * proven checkpoint at freeze time and what `withdrawFrozenNotes` will verify against. Used by
   * the escape-door test that drives `buildFrozenNotesEscapeDoorProof` directly; the regular bridge helpers
   * only need the root and route through `ensureFreezeArchiveResolvable` instead.
   */
  async getFrozenArchive(): Promise<ArchiveRef> {
    const frozenArchiveRoot = await this.ensureFreezeArchiveResolvable();
    return await resolveArchive(this.rollupSetup.context.aztecNode, frozenArchiveRoot);
  }

  /**
   * Nudge the test sequencer until the freeze archive's witness-reference block is on chain, then
   * return the freeze archive root. Required before any `l1Ops.withdraw*PendingMessage` /
   * `withdrawFrozenNotes` call in this fixture — those APIs read the freeze archive root directly
   * from the portal and resolve it once internally, which fails in this test env if no block has
   * been produced after the freeze checkpoint.
   */
  async ensureFreezeArchiveResolvable(): Promise<Fr> {
    const frozenArchiveRoot = await this.getFrozenArchiveRoot();
    const freezeEndBlock = await this.rollupSetup.context.aztecNode.getBlockByArchive(frozenArchiveRoot);
    if (!freezeEndBlock) {
      throw new Error(`No L2 block matches the freeze archive ${frozenArchiveRoot}`);
    }
    await this.rollupSetup.ensureArchiveForBlock(freezeEndBlock.number);
    return frozenArchiveRoot;
  }

  /**
   * L1 finalize for the frozen withdraw path: assumes `freeze()` has already been called AND that
   * the burn block has been proven (caller is responsible for `rollupSetup.waitForReceiptProven`
   * BEFORE freezing — otherwise the freeze archive won't include the burn). Signs a frozen-exit
   * finalization against the freeze archive and submits TEEPortal.withdrawPendingMessage.
   * `l1Ops.withdrawPendingMessage` reads the freeze archive root directly from the portal; this
   * helper only nudges the sequencer so its `resolveArchive` succeeds.
   */
  async completeFrozenWithdraw(
    initiation: l1Ops.WithdrawInitiation,
    l1Recipient: EthAddress,
    amount: bigint,
  ): Promise<void> {
    // The outbox membership witness l1Ops.withdrawPendingMessage looks up is only available
    // once the burn epoch is proven (which must have happened BEFORE the freeze so the freeze
    // archive includes the burn).
    await this.rollupSetup.assertReceiptProven(initiation.receipt);
    await this.ensureFreezeArchiveResolvable();

    await l1Ops.withdrawPendingMessage(this.l1Ctx(), { initiation, l1Recipient, amount }, { waitForReceipt: true });
  }

  /**
   * Frozen-notes forced exit on the (already-frozen) L1 portal. Builds the TEE-signed finalisation
   * + escape-door proof for `notes` internally, then submits TEEPortal.withdrawFrozenNotes. Caller
   * picks which notes to escape — enumerate via `getFrozenNotesEscapeDoorCandidates` and optionally filter.
   */
  async withdrawFrozenNotes(
    owner: AztecAddress,
    l1Recipient: EthAddress,
    notes: NullificationEffectData[],
  ): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    await l1Ops.withdrawFrozenNotes(
      this.l1Ctx(),
      {
        owner,
        l1Recipient,
        notes,
        resolveSpendMetadata: this.resolveSpendMetadata,
      },
      { waitForReceipt: true },
    );
  }

  /**
   * Frozen-message exit on the (already-frozen) L1 portal. Builds the TEE-signed finalisation
   * + Noir proof for a single L1->L2 deposit that never landed on L2 before freeze and submits
   * `TEEPortal.withdrawFrozenMessage` to refund `amount` to `l1Recipient`. Resolves the
   * `l2Recipient`'s address preimage + master tagging secret key from `initialFundedAccounts` for
   * the second-factor Schnorr signature the circuit verifies under `tpk_m`.
   */
  async withdrawFrozenMessage(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    sharedSecret: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    const recipient = await this.resolveEscapeDoorRecipient(args.l2Recipient);
    await l1Ops.withdrawFrozenMessage(
      this.l1Ctx(),
      {
        ...args,
        l2RecipientAddressPreimage: recipient.addressPreimage,
        l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
      },
      { waitForReceipt: true },
    );
  }

  /**
   * Unprocessed-message exit on the (already-frozen) L1 portal. Builds the inbox sibling path
   * from `MessageSent` events on the L1 inbox, then delegates to `l1Ops.withdrawUnprocessedMessage`
   * to build the TEE-signed finalisation + Noir proof and submit `TEEPortal.withdrawUnprocessedMessage`.
   * Refunds `amount` to `l1Recipient` for a deposit whose L1->L2 message landed in the L1 inbox
   * but was never absorbed into a proven L2 block before the portal froze. Resolves the
   * `l2Recipient`'s address preimage + master tagging secret key from `initialFundedAccounts` for
   * the second-factor Schnorr signature the circuit verifies under `tpk_m`.
   */
  async withdrawUnprocessedMessage(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    sharedSecret: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    const recipient = await this.resolveEscapeDoorRecipient(args.l2Recipient);
    const inbox = this.inboxContract();
    const inboxSiblingPath = await buildInboxSiblingPath(inbox, args.messageLeafIndex);
    await l1Ops.withdrawUnprocessedMessage(
      this.l1Ctx(),
      {
        ...args,
        l2RecipientAddressPreimage: recipient.addressPreimage,
        l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
        inboxSiblingPath,
      },
      { waitForReceipt: true },
    );
  }

  /**
   * Read the L1 Inbox's `inProgress` checkpoint number — the open subtree that still accepts
   * incoming `sendL2Message` calls. `withdrawUnprocessedMessage` requires the deposit's checkpoint
   * to be *closed* (`checkpointNumber < inProgress`), so tests that need to drive an unprocessed
   * deposit's checkpoint past the boundary use this to poll.
   */
  async getInboxInProgress(): Promise<bigint> {
    return (await this.inboxContract().getState()).treeInProgress;
  }

  /** Build an `InboxContract` wrapper bound to the rollup setup's L1 Inbox. */
  private inboxContract(): InboxContract {
    const { l1Client, l1ContractAddresses } = this.rollupSetup.context.deployL1ContractsValues;
    return new InboxContract(l1Client, l1ContractAddresses.inboxAddress);
  }

  /**
   * Resolve a funded account's address preimage and master tagging secret key by address. Used by
   * {@link withdrawFrozenMessage} and {@link withdrawUnprocessedMessage} to feed each escape door's
   * second-factor signature. Delegates to oxide-client's {@link buildSpendMetadata} so the key
   * derivation matches the production code path; `creationTxHash` isn't used by the message routes,
   * so any placeholder works there.
   */
  private async resolveEscapeDoorRecipient(
    l2Recipient: AztecAddress,
  ): Promise<{ addressPreimage: CompleteAddress; masterTaggingSecretKey: GrumpkinScalar }> {
    const entry = this.rollupSetup.context.initialFundedAccounts.find(a => a.address.equals(l2Recipient));
    if (!entry) {
      throw new Error(`No initialFundedAccounts entry for l2Recipient ${l2Recipient}`);
    }
    const meta = await buildSpendMetadata({
      secret: entry.secret,
      salt: entry.salt,
      signingKey: entry.signingKey,
      creationTxHash: TxHash.zero(),
    });
    return {
      addressPreimage: meta.ownerAddressPreimage,
      masterTaggingSecretKey: meta.masterTaggingSecretKey,
    };
  }

  /** Read `owner`'s private bridged-token balance by simulating `balance_of_private` as `owner`. */
  async getPrivateBalance(owner: AztecAddress): Promise<bigint> {
    return (await this.contract.methods.balance_of_private(owner).simulate({ from: owner })).result;
  }

  /** Read the public ERC20 balance of an L1 address. */
  async getPublicTokenBalance(l1Address: EthAddress): Promise<bigint> {
    return (await this.token.read.balanceOf([l1Address.toString()])) as bigint;
  }

  /**
   * Read the L1 portal's underlying ERC20 balance — the total amount currently locked in this bridge.
   * Increases on `deposit`, decreases on `completeWithdraw` / `completeFrozenWithdraw` / `withdrawFrozenNotes`.
   */
  async getBridgeBalance(): Promise<bigint> {
    return (await this.token.read.balanceOf([this.portal.address.toString()])) as bigint;
  }

  // ---------- private helpers ----------

  /** L2SubmitContext shape oxide-client `l2Ops.submit` expects. */
  private subCtx(): l2Ops.L2SubmitContext {
    const { wallet, aztecNode } = this.rollupSetup.context;
    return { wallet, node: aztecNode };
  }

  /** L1SubmitContext shape oxide-client `l1Ops.*` (withdraw / withdrawPendingMessage /
   *  withdrawFrozenNotes) expects. */
  private l1Ctx(): l1Ops.L1SubmitContext {
    return {
      portal: this.portal,
      node: this.rollupSetup.context.aztecNode,
      signer: this.signer,
      contract: this.contract.address,
    };
  }
}
