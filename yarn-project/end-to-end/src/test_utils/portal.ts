import { InitialAccountData } from '@aztec/accounts/testing';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import { InboxContract } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash, type TxReceipt } from '@aztec/stdlib/tx';

import { type OxidePortalContract, type PoolContract, TestERC20Abi } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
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
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import type { GetContractReturnType } from 'viem';

import { buildInboxSiblingPath } from './inbox_sibling_path.js';
import type { DeployedPortalL1Contracts } from './portal_factory.js';
import { type TeeAttestationChain, registerTeeSigner } from './register_tee_signer.js';
import type { RollupSetup } from './rollup_setup.js';

/** Build the `(nullified) => SpendMetadata` callback the portal ops expect, backed by a fixed account list. */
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
      // Deriving a genesis account's preimage through the constructor-based Schnorr class yields a
      // different address, and the TEE then rejects the spend.
      initializerless: entry.type === 'schnorr_initializerless',
    });
  };
}

/**
 * A single portal instance produced by `PortalFactory.deployPortal(...)`: one set of L1 contracts, one L2
 * `OxideTokenContract`, and one TEE signer, on top of a shared `RollupSetup`. Token operations delegate to
 * `@oxide/oxide-client` so the production wire-up is what gets tested.
 */
export class Portal {
  readonly frozenNotesRefundVerifierAddress: EthAddress;
  readonly frozenDepositRefundVerifierAddress: EthAddress;
  readonly unprocessedDepositRefundVerifierAddress: EthAddress;
  readonly portal: OxidePortalContract;
  readonly pool: PoolContract;
  readonly withdrawalSubsidyManagerAddress: EthAddress;
  readonly token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
  readonly resolveSpendMetadata: SpendMetadataResolver;
  private pendingOperations: l2Ops.Operation[] = [];

  constructor(
    private readonly rollupSetup: RollupSetup,
    l1Contracts: DeployedPortalL1Contracts,
    /** Deployed L2 token contract bound to the L1 portal. */
    public readonly contract: OxideTokenContract,
    /** Portal identity bound at signer construction time. */
    public readonly portalContext: PortalContext,
    /** TEE signer paired with the portal, already registered on L1 and consumed on L2. */
    public readonly signer: TeeSigner,
    /** Aztec address that deployed the L2 contract and consumed the TEE registration. */
    public readonly deployer: AztecAddress,
    /** Cert chain + PCR0 the portal attests against; lets {@link registerPeerSigner} add more peers. */
    private readonly attestation: TeeAttestationChain,
  ) {
    this.frozenNotesRefundVerifierAddress = l1Contracts.frozenNotesRefundVerifierAddress;
    this.frozenDepositRefundVerifierAddress = l1Contracts.frozenDepositRefundVerifierAddress;
    this.unprocessedDepositRefundVerifierAddress = l1Contracts.unprocessedDepositRefundVerifierAddress;
    this.portal = l1Contracts.portal;
    this.pool = l1Contracts.pool;
    this.withdrawalSubsidyManagerAddress = l1Contracts.withdrawalSubsidyManagerAddress;
    this.token = l1Contracts.token;
    this.resolveSpendMetadata = makeSpendMetadataResolver(rollupSetup.fundedAccounts);
  }

  async deposit(recipient: AztecAddress, amount: bigint, sharedSecretSalt: Fr): Promise<l1Ops.DepositResult> {
    return await l1Ops.deposit(this.portal, { recipient, amount, sharedSecretSalt }, { waitForReceipt: true });
  }

  async storeUnclaimedDeposit(
    recipient: AztecAddress,
    amount: bigint,
    sharedSecretSalt: Fr,
    inboxIndex: bigint,
  ): Promise<void> {
    await this.contract.methods
      .store_unclaimed_deposit(new Fr(inboxIndex), amount, recipient, sharedSecretSalt)
      .simulate({ from: recipient });
  }

  async transfer(from: AztecAddress, to: AztecAddress, amount: bigint): Promise<TxReceipt> {
    const { receipt } = await this.transferOps(from, to, amount).submit(from);
    return receipt;
  }

  /** Burns notes on L2 and emits the L2 -> L1 withdrawal message. Finalize on L1 with `completeWithdraw`. */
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

  transferOps(from: AztecAddress, to: AztecAddress, amount: bigint): this {
    this.pendingOperations.push({ kind: 'transfer', from, to, amount });
    return this;
  }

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
   * Send everything staged via {@link transferOps}/{@link withdrawOps} as a single tx from `from`. The buffer
   * is cleared before the send, so a failed submit leaves nothing behind for a retry to double-submit.
   */
  async submit(from: AztecAddress): Promise<l2Ops.SubmitResult> {
    if (this.pendingOperations.length === 0) {
      throw new Error('Portal.submit: no operations staged - call transferOps/withdrawOps first');
    }
    const operations = this.pendingOperations;
    this.pendingOperations = [];
    return await l2Ops.submit(this.subCtx(), from, {
      contract: this.contract,
      signer: this.signer,
      operations,
      resolveSpendMetadata: this.resolveSpendMetadata,
      resolveClaimantMetadata: async recipient => {
        const { addressPreimage, masterNullifierHidingKey } =
          await this.getFundedAccountsCompleteAddressAndTsk(recipient);
        return { ownerAddressPreimage: addressPreimage, masterNullifierHidingKey };
      },
    });
  }

  /**
   * L1 finalize for the withdraw path, before or after a freeze. Caller MUST have already run
   * `rollupSetup.waitForReceiptProven(initiation.receipt)` so the outbox witness is available.
   */
  async completeWithdraw(initiation: l1Ops.WithdrawInitiation, withdrawalIndex: number): Promise<void> {
    this.assertProverNodeForOutbox('completeWithdraw');
    await l1Ops.withdraw(this.l1Ctx(), { initiation, withdrawalIndex }, { waitForReceipt: true });
  }

  /**
   * L1 finalize when the caller only has the burn tx hash — the path a third-party finalizer takes. Pass a
   * {@link registerPeerSigner} result to finalize with a different enclave than the one that burned.
   */
  async completeWithdrawPublished(
    burnTxHash: TxHash,
    withdrawalIndex: number,
    signer: TeeSigner = this.signer,
  ): Promise<void> {
    this.assertProverNodeForOutbox('completeWithdrawPublished');
    const burnReceipt = await this.rollupSetup.context.aztecNode.getTxReceipt(burnTxHash);
    const archiveRoot = await this.rollupSetup.getArchiveRootForReceipt(burnReceipt);
    await l1Ops.withdrawPublished(
      this.l1Ctx(signer),
      { txHash: burnTxHash, archiveRoot, withdrawalIndex },
      { waitForReceipt: true },
    );
  }

  async registerPeerSigner(): Promise<LocalTeeSigner> {
    const peer = LocalTeeSigner.random(this.portalContext);
    await registerTeeSigner({
      portal: this.portal,
      l2Token: this.contract,
      rollupSetup: this.rollupSetup,
      deployer: this.deployer,
      attestation: this.attestation,
      signer: peer,
    });
    return peer;
  }

  /**
   * Outbox roots land on L1 via a real epoch proof or the AutomineSequencer's synthetic settle; fail
   * fast when the suite has neither (pipelined sequencer with no prover node).
   */
  private assertProverNodeForOutbox(flow: string): void {
    const ctx = this.rollupSetup.context;
    if (!ctx.proverNode && !ctx.aztecNodeService.getAutomineSequencer()) {
      throw new Error(
        `${flow} consumes an L1 outbox message, but this setup runs no prover node and no ` +
          'AutomineSequencer, so nothing ever inserts outbox roots.',
      );
    }
  }

  /** Freeze the L1 portal — deposits and claims revert from here on. Returns the captured freeze archive root. */
  async freeze(): Promise<Fr> {
    await this.portal.freeze({ waitForReceipt: true });
    return await this.getFrozenArchiveRoot();
  }

  async getFrozenArchiveRoot(): Promise<Fr> {
    const root = await this.portal.getFreezeArchive();
    if (root.equals(Fr.ZERO)) {
      throw new Error('Portal not frozen');
    }
    return root;
  }

  /** The freeze archive as a full `ArchiveRef`, for tests that drive the refund proof builders directly. */
  async getFrozenArchive(): Promise<ArchiveRef> {
    const frozenArchiveRoot = await this.getFrozenArchiveRoot();
    return await resolveArchive(this.rollupSetup.context.aztecNode, frozenArchiveRoot);
  }

  async refundFrozenNotes(args: {
    owner: AztecAddress;
    l1Recipient: EthAddress;
    notesToRefund: NullificationEffectData[];
    processorTip?: bigint;
  }): Promise<void> {
    await l1Ops.refundFrozenNotes(
      this.l1Ctx(),
      {
        ...args,
        resolveSpendMetadata: this.resolveSpendMetadata,
      },
      { waitForReceipt: true },
    );
  }

  /** Refund a deposit that never landed on L2 before the freeze. */
  async refundFrozenDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    await l1Ops.refundFrozenDeposit(
      this.l1Ctx(),
      {
        ...args,
        l2RecipientAddressPreimage: recipient.addressPreimage,
        l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
        l2RecipientMasterNullifierHidingKey: recipient.masterNullifierHidingKey,
      },
      { waitForReceipt: true },
    );
  }

  async refundUnprocessedDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    const inbox = this.inboxContract();
    const inboxSiblingPath = await buildInboxSiblingPath(inbox, args.messageLeafIndex);
    await l1Ops.refundUnprocessedDeposit(
      this.l1Ctx(),
      {
        ...args,
        l2RecipientAddressPreimage: recipient.addressPreimage,
        l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
        l2RecipientMasterNullifierHidingKey: recipient.masterNullifierHidingKey,
        inboxSiblingPath,
      },
      { waitForReceipt: true },
    );
  }

  /** Frozen-notes refund dispatched through the Atlatl `Pool`. */
  async processRefundFrozenNotes(args: {
    owner: AztecAddress;
    l1Recipient: EthAddress;
    notesToRefund: NullificationEffectData[];
    processorTip: bigint;
  }): Promise<void> {
    const request = await buildProcessRefundFrozenNotesRequest(this.l1Ctx(), {
      ...args,
      resolveSpendMetadata: this.resolveSpendMetadata,
    });
    await this.pool.processWithdrawals(
      this.portal.address,
      this.withdrawalSubsidyManagerAddress,
      [request],
      { perOp: 0n, batch: 0n },
      {
        waitForReceipt: true,
      },
    );
  }

  /** Frozen-deposit refund dispatched through the Atlatl `Pool`. */
  async processRefundFrozenDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    const request = await buildProcessRefundFrozenDepositRequest(this.l1Ctx(), {
      ...args,
      l2RecipientAddressPreimage: recipient.addressPreimage,
      l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
      l2RecipientMasterNullifierHidingKey: recipient.masterNullifierHidingKey,
    });
    await this.pool.processWithdrawals(
      this.portal.address,
      this.withdrawalSubsidyManagerAddress,
      [request],
      { perOp: 0n, batch: 0n },
      {
        waitForReceipt: true,
      },
    );
  }

  /** Unprocessed-deposit refund dispatched through the Atlatl `Pool`. */
  async processRefundUnprocessedDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.getFundedAccountsCompleteAddressAndTsk(args.l2Recipient);
    const inboxSiblingPath = await buildInboxSiblingPath(this.inboxContract(), args.messageLeafIndex);
    const request = await buildProcessRefundUnprocessedDepositRequest(this.l1Ctx(), {
      ...args,
      l2RecipientAddressPreimage: recipient.addressPreimage,
      l2RecipientMasterTaggingSecretKey: recipient.masterTaggingSecretKey,
      l2RecipientMasterNullifierHidingKey: recipient.masterNullifierHidingKey,
      inboxSiblingPath,
    });
    await this.pool.processWithdrawals(
      this.portal.address,
      this.withdrawalSubsidyManagerAddress,
      [request],
      { perOp: 0n, batch: 0n },
      {
        waitForReceipt: true,
      },
    );
  }

  /** Read the L1 Inbox's in-progress checkpoint number. */
  async getInboxInProgress(): Promise<bigint> {
    return (await this.inboxContract().getState()).treeInProgress;
  }

  private inboxContract(): InboxContract {
    const { l1Client, l1ContractAddresses } = this.rollupSetup.context.deployL1ContractsValues;
    return new InboxContract(l1Client, l1ContractAddresses.inboxAddress);
  }

  private async getFundedAccountsCompleteAddressAndTsk(l2Recipient: AztecAddress): Promise<{
    addressPreimage: CompleteAddress;
    masterTaggingSecretKey: GrumpkinScalar;
    masterNullifierHidingKey: GrumpkinScalar;
  }> {
    const entry = this.rollupSetup.fundedAccounts.find(a => a.address.equals(l2Recipient));
    if (!entry) {
      throw new Error(`No fundedAccounts entry for l2Recipient ${l2Recipient}`);
    }
    const meta = await buildSpendMetadata({
      secret: entry.secret,
      salt: entry.salt,
      signingKey: entry.signingKey,
      creationTxHash: TxHash.zero(),
      initializerless: entry.type === 'schnorr_initializerless',
    });
    return {
      addressPreimage: meta.ownerAddressPreimage,
      masterTaggingSecretKey: meta.masterTaggingSecretKey,
      masterNullifierHidingKey: meta.masterNullifierHidingKey,
    };
  }

  async getPrivateBalance(owner: AztecAddress): Promise<bigint> {
    return (await this.contract.methods.balance_of(owner).simulate({ from: owner })).result;
  }

  async getPublicTokenBalance(l1Address: EthAddress): Promise<bigint> {
    return (await this.token.read.balanceOf([l1Address.toString()])) as bigint;
  }

  /** The underlying ERC20 currently locked in this portal. */
  async getPortalBalance(): Promise<bigint> {
    return (await this.token.read.balanceOf([this.portal.address.toString()])) as bigint;
  }

  // ---------- private helpers ----------

  private subCtx(): l2Ops.L2SubmitContext {
    const { wallet, aztecNode } = this.rollupSetup.context;
    return { wallet, node: aztecNode };
  }

  private l1Ctx(signer: TeeSigner = this.signer): l1Ops.L1SubmitContext {
    return {
      portal: this.portal,
      node: this.rollupSetup.context.aztecNode,
      signer,
      l2Token: this.contract.address,
    };
  }
}
