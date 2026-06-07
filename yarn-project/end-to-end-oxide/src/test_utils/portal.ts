// A single portal instance: one set of L1 contracts (OxideTestERC20 + TEEPortal +
// FrozenNotes/FrozenDeposit refund verifiers), one
// L2 `AssertedTokenContract`, and one TEE signer. Token operations delegate to `@oxide/oxide-client/operations`
// so the production wire-up (reset_randomness_index, strict-mode capsule, BatchCall layout) is what's tested.
import { InitialAccountData } from '@aztec/accounts/testing';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import { InboxContract } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash, type TxReceipt } from '@aztec/stdlib/tx';

import { OxideTestERC20Abi, type PoolContract, type TEEPortalContract } from '@oxide/l1-contracts';
import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import {
  buildProcessRefundFrozenDepositRequest,
  buildProcessRefundFrozenNotesRequest,
  buildProcessRefundUnprocessedDepositRequest,
} from '@oxide/oxide-client/atlatl/index.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import type { PortalContext, TeeSigner } from '@oxide/oxide-lib/types.js';

import type { GetContractReturnType } from 'viem';

import { AssertedTokenContract } from '../../artifacts/AssertedToken.js';
import { buildInboxSiblingPath } from './inbox_sibling_path.js';
import type { DeployedPortalL1Contracts } from './portal_factory.js';
import type { RollupSetup } from './rollup_setup.js';

/**
 * Build the `(nullified) => SpendMetadata` callback the portal ops + helpers expect. Looks the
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
  /** Archive root the portal captured at freeze time; the refund proof must verify against this. */
  archiveRoot: Fr;
}

/**
 * A single portal instance produced by `PortalFactory.deployPortal(...)`. Bound to one set of L1 contracts
 * (OxideTestERC20 + TEEPortal + FrozenNotes/FrozenDeposit refund verifiers), one L2 `AssertedTokenContract`,
 * and one TEE signer; uses the supplied `RollupSetup` for shared rollup/accounts/wallet/aztecNode access.
 */
export class Portal {
  readonly frozenNotesRefundVerifierAddress: EthAddress;
  readonly frozenDepositRefundVerifierAddress: EthAddress;
  readonly unprocessedDepositRefundVerifierAddress: EthAddress;
  readonly portal: TEEPortalContract;
  readonly pool: PoolContract;
  readonly subsidyManagerAddress: EthAddress;
  readonly token: GetContractReturnType<typeof OxideTestERC20Abi, ExtendedViemWalletClient>;
  readonly resolveSpendMetadata: SpendMetadataResolver;
  /**
   * Buffer of operations staged by {@link claimOps}/{@link transferOps}/{@link withdrawOps},
   * to be flushed in one tx by {@link submit}. The buffer is per-portal so a single test can
   * mix calls without a per-batch builder object — call `submit` to drain it.
   */
  private pendingOperations: l2Ops.Operation[] = [];

  constructor(
    private readonly rollupSetup: RollupSetup,
    l1Contracts: DeployedPortalL1Contracts,
    /** Deployed L2 token contract bound to the L1 portal. */
    public readonly contract: AssertedTokenContract,
    /** Portal identity bound at signer construction time. */
    public readonly portalContext: PortalContext,
    /** TEE signer paired with the portal, already registered on L1 and consumed on L2. */
    public readonly signer: TeeSigner,
    /** Aztec address that deployed the L2 contract and consumed the TEE registration. */
    public readonly deployer: AztecAddress,
  ) {
    this.frozenNotesRefundVerifierAddress = l1Contracts.frozenNotesRefundVerifierAddress;
    this.frozenDepositRefundVerifierAddress = l1Contracts.frozenDepositRefundVerifierAddress;
    this.unprocessedDepositRefundVerifierAddress = l1Contracts.unprocessedDepositRefundVerifierAddress;
    this.portal = l1Contracts.portal;
    this.pool = l1Contracts.pool;
    this.subsidyManagerAddress = l1Contracts.subsidyManagerAddress;
    this.token = l1Contracts.token;
    this.resolveSpendMetadata = makeSpendMetadataResolver(rollupSetup.context.initialFundedAccounts);
  }

  /**
   * L1 deposit: lock `amount` of underlying ERC20 in the portal, addressed (via stealth recipient
   * hash) to `recipient`. Delegates to `oxide-client::l1Ops.deposit`.
   */
  async deposit(
    recipient: AztecAddress,
    amount: bigint,
    messageSecret: Fr = Fr.random(),
  ): Promise<l1Ops.DepositResult> {
    return await l1Ops.deposit(this.portal, { recipient, amount, messageSecret }, { waitForReceipt: true });
  }

  /** L2 claim of an L1 -> L2 deposit message. Delegates to `oxide-client::l2Ops.submit`. */
  async claim(
    recipient: AztecAddress,
    amount: bigint,
    messageSecret: Fr,
    messageLeafIndex: bigint,
    messageKey: Fr,
  ): Promise<TxReceipt> {
    const { receipt } = await this.claimOps(recipient, amount, messageSecret, messageLeafIndex, messageKey).submit(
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
   * L2 -> L1 withdraw initiation: burns notes on L2 and emits the L2 -> L1 withdrawal message. The L1
   * finalize step is `completeWithdraw` (normal) or `completeFrozenWithdraw` (after a freeze).
   * Delegates to `oxide-client::l2Ops.submit`.
   */
  async withdraw(
    from: AztecAddress,
    l1Recipient: EthAddress,
    amount: bigint,
    processorTip: bigint = 0n,
    proverTip: bigint = 0n,
  ): Promise<l1Ops.WithdrawInitiation> {
    return await this.withdrawOps(from, l1Recipient, amount, processorTip, proverTip).submit(from);
  }

  // ---------- batch builder: stage ops, then flush with `submit` ----------

  /** Stage an L1 -> L2 deposit claim onto the pending-ops buffer. Send with {@link submit}. */
  claimOps(recipient: AztecAddress, amount: bigint, messageSecret: Fr, messageLeafIndex: bigint, messageKey: Fr): this {
    this.pendingOperations.push({ kind: 'claim', recipient, amount, messageSecret, messageLeafIndex, messageKey });
    return this;
  }

  /** Stage an L2 -> L2 transfer onto the pending-ops buffer. Send with {@link submit}. */
  transferOps(from: AztecAddress, to: AztecAddress, amount: bigint): this {
    this.pendingOperations.push({ kind: 'transfer', from, to, amount });
    return this;
  }

  /** Stage an L2 -> L1 withdraw initiation onto the pending-ops buffer. Send with {@link submit}. */
  withdrawOps(
    from: AztecAddress,
    l1Recipient: EthAddress,
    amount: bigint,
    processorTip: bigint = 0n,
    proverTip: bigint = 0n,
  ): this {
    this.pendingOperations.push({ kind: 'withdraw', from, l1Recipient, amount, processorTip, proverTip });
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
      throw new Error('Portal.submit: no operations staged - call claimOps/transferOps/withdrawOps first');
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
   * signs the withdrawal finalization, and submits TEEPortal.withdraw.
   * Caller MUST have already run `rollupSetup.waitForReceiptProven(initiation.receipt)` so the withdraw block's archive
   * is committed on L1 — otherwise the outbox witness lookup spins until it times out.
   */
  async completeWithdraw(initiation: l1Ops.WithdrawInitiation, withdrawalIndex: number): Promise<void> {
    const archiveRoot = await this.rollupSetup.ensureArchiveRootForReceipt(initiation.receipt);
    await l1Ops.withdraw(this.l1Ctx(), { initiation, archiveRoot, withdrawalIndex }, { waitForReceipt: true });
  }

  /**
   * L1 finalize for the normal withdraw path, when the caller only has the burn tx hash. Reads
   * the published-withdrawal log out of the burn tx on L2, looks up the archive containing the
   * burn checkpoint, and submits TEEPortal.withdraw via `l1Ops.withdrawPublished`. Same on-chain
   * effect as `completeWithdraw` but exercises the path a third-party finalizer would use.
   */
  async completeWithdrawPublished(burnTxHash: TxHash, withdrawalIndex: number): Promise<void> {
    const burnReceipt = await this.rollupSetup.context.aztecNode.getTxReceipt(burnTxHash);
    const archiveRoot = await this.rollupSetup.ensureArchiveRootForReceipt(burnReceipt);
    await l1Ops.withdrawPublished(
      this.l1Ctx(),
      { txHash: burnTxHash, archiveRoot, withdrawalIndex },
      { waitForReceipt: true },
    );
  }

  /**
   * Freeze the L1 portal: subsequent deposits/claims revert and an refund withdrawal becomes the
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
      throw new Error('Portal not frozen');
    }
    return root;
  }

  /**
   * Read the frozen archive from the portal as a full `ArchiveRef` — it's the rollup's current
   * proven checkpoint at freeze time and what `refundFrozenNotes` will verify against. Used by
   * the refund test that drives `buildFrozenNotesRefundProof` directly; the regular portal helpers
   * only need the root and route through `ensureFreezeArchiveResolvable` instead.
   */
  async getFrozenArchive(): Promise<ArchiveRef> {
    const frozenArchiveRoot = await this.ensureFreezeArchiveResolvable();
    return await resolveArchive(this.rollupSetup.context.aztecNode, frozenArchiveRoot);
  }

  /**
   * Nudge the test sequencer until the freeze archive's witness-reference block is on chain, then
   * return the freeze archive root. Required before any `l1Ops.refundWithdrawal` /
   * `refundFrozenNotes` call in this fixture — those APIs read the freeze archive root directly
   * from the portal and resolve it once internally, which fails in this test env if no block has
   * been produced after the freeze checkpoint.
   */
  async ensureFreezeArchiveResolvable(): Promise<Fr> {
    const frozenArchiveRoot = await this.getFrozenArchiveRoot();
    const freezeEndBlock = await this.rollupSetup.context.aztecNode.getBlockData({ archive: frozenArchiveRoot });
    if (!freezeEndBlock) {
      throw new Error(`No L2 block matches the freeze archive ${frozenArchiveRoot}`);
    }
    await this.rollupSetup.ensureArchiveForBlock(freezeEndBlock.header.getBlockNumber());
    return frozenArchiveRoot;
  }

  /**
   * L1 finalize for the frozen withdraw path: assumes `freeze()` has already been called AND that
   * the burn block has been proven (caller is responsible for `rollupSetup.waitForReceiptProven`
   * BEFORE freezing — otherwise the freeze archive won't include the burn). Signs a frozen-withdrawal
   * finalization against the freeze archive and submits TEEPortal.refundWithdrawal.
   * `l1Ops.refundWithdrawal` reads the freeze archive root directly from the portal; this
   * helper only nudges the sequencer so its `resolveArchive` succeeds.
   */
  async completeFrozenWithdraw(initiation: l1Ops.WithdrawInitiation, withdrawalIndex: number): Promise<void> {
    // The outbox membership witness l1Ops.refundWithdrawal looks up is only available
    // once the burn epoch is proven (which must have happened BEFORE the freeze so the freeze
    // archive includes the burn).
    await this.rollupSetup.assertReceiptProven(initiation.receipt);
    await this.ensureFreezeArchiveResolvable();

    await l1Ops.refundWithdrawal(this.l1Ctx(), { initiation, withdrawalIndex }, { waitForReceipt: true });
  }

  /**
   * Frozen-notes refund on the (already-frozen) L1 portal. Builds the TEE-signed finalisation
   * + refund proof for `notes` internally, then submits TEEPortal.refundFrozenNotes. Caller
   * picks which notes to escape — enumerate via `getFrozenNotesRefundCandidates` and optionally filter.
   */
  async refundFrozenNotes(args: {
    owner: AztecAddress;
    l1Recipient: EthAddress;
    notes: NullificationEffectData[];
    processorTip?: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    await l1Ops.refundFrozenNotes(
      this.l1Ctx(),
      {
        ...args,
        resolveSpendMetadata: this.resolveSpendMetadata,
      },
      { waitForReceipt: true },
    );
  }

  /**
   * Frozen-deposit refund on the (already-frozen) L1 portal. Builds the TEE-signed finalisation
   * + Noir proof for a single L1->L2 deposit that never landed on L2 before freeze and submits
   * `TEEPortal.refundFrozenDeposit` to refund `amount` to `l1Recipient`. Resolves the
   * `l2Recipient`'s address preimage + master tagging secret key from `initialFundedAccounts` for
   * the second-factor Schnorr signature the circuit verifies under `tpk_m`.
   */
  async refundFrozenDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    await l1Ops.refundFrozenDeposit(
      this.l1Ctx(),
      {
        ...args,
        l2RecipientAddressPreimage: recipient.addressPreimage,
        l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
      },
      { waitForReceipt: true },
    );
  }

  async refundUnprocessedDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    const inbox = this.inboxContract();
    const inboxSiblingPath = await buildInboxSiblingPath(inbox, args.messageLeafIndex);
    await l1Ops.refundUnprocessedDeposit(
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
   * Frozen-notes refund dispatched through the Atlatl `Pool`.
   */
  async processRefundFrozenNotes(args: {
    owner: AztecAddress;
    l1Recipient: EthAddress;
    notes: NullificationEffectData[];
    processorTip: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    const request = await buildProcessRefundFrozenNotesRequest(this.l1Ctx(), {
      ...args,
      resolveSpendMetadata: this.resolveSpendMetadata,
    });
    await this.pool.processWithdrawals(this.portal.address, this.subsidyManagerAddress, [request], 0n, {
      waitForReceipt: true,
    });
  }

  /** Frozen-deposit refund dispatched through the Atlatl `Pool`. */
  async processRefundFrozenDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    const request = await buildProcessRefundFrozenDepositRequest(this.l1Ctx(), {
      ...args,
      l2RecipientAddressPreimage: recipient.addressPreimage,
      l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
    });
    await this.pool.processWithdrawals(this.portal.address, this.subsidyManagerAddress, [request], 0n, {
      waitForReceipt: true,
    });
  }

  /** Unprocessed-deposit refund dispatched through the Atlatl `Pool`. */
  async processRefundUnprocessedDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
  }): Promise<void> {
    await this.ensureFreezeArchiveResolvable();
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    const inboxSiblingPath = await buildInboxSiblingPath(this.inboxContract(), args.messageLeafIndex);
    const request = await buildProcessRefundUnprocessedDepositRequest(this.l1Ctx(), {
      ...args,
      l2RecipientAddressPreimage: recipient.addressPreimage,
      l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
      inboxSiblingPath,
    });
    await this.pool.processWithdrawals(this.portal.address, this.subsidyManagerAddress, [request], 0n, {
      waitForReceipt: true,
    });
  }

  /**
   * Read the L1 Inbox's `inProgress` checkpoint number.
   */
  async getInboxInProgress(): Promise<bigint> {
    return (await this.inboxContract().getState()).treeInProgress;
  }

  private inboxContract(): InboxContract {
    const { l1Client, l1ContractAddresses } = this.rollupSetup.context.deployL1ContractsValues;
    return new InboxContract(l1Client, l1ContractAddresses.inboxAddress);
  }

  private async getFundedAccountsCompleteAddressAndTsk(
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

  /** Read `owner`'s private portal-token balance by simulating `balance_of_private` as `owner`. */
  async getPrivateBalance(owner: AztecAddress): Promise<bigint> {
    return (await this.contract.methods.balance_of_private(owner).simulate({ from: owner })).result;
  }

  /** Read the public ERC20 balance of an L1 address. */
  async getPublicTokenBalance(l1Address: EthAddress): Promise<bigint> {
    return (await this.token.read.balanceOf([l1Address.toString()])) as bigint;
  }

  /**
   * Read the L1 portal's underlying ERC20 balance — the total amount currently locked in this portal.
   * Increases on `deposit`, decreases on `completeWithdraw` / `completeFrozenWithdraw` / `refundFrozenNotes`.
   */
  async getPortalBalance(): Promise<bigint> {
    return (await this.token.read.balanceOf([this.portal.address.toString()])) as bigint;
  }

  // ---------- private helpers ----------

  /** L2SubmitContext shape oxide-client `l2Ops.submit` expects. */
  private subCtx(): l2Ops.L2SubmitContext {
    const { wallet, aztecNode } = this.rollupSetup.context;
    return { wallet, node: aztecNode };
  }

  /** L1SubmitContext shape oxide-client `l1Ops.*` (withdraw / refundWithdrawal /
   *  refundFrozenNotes) expects. */
  private l1Ctx(): l1Ops.L1SubmitContext {
    return {
      portal: this.portal,
      node: this.rollupSetup.context.aztecNode,
      signer: this.signer,
      contract: this.contract.address,
    };
  }
}
