// A single portal instance: one set of L1 contracts (TestERC20 + OxidePortal +
// FrozenNotes/FrozenDeposit refund verifiers), one
// L2 `OxideTokenContract`, and one TEE signer. Token operations delegate to `@oxide/oxide-client/operations`
// so the production wire-up (strict-mode capsule, BatchCall layout) is what's tested.
import { InitialAccountData } from '@aztec/accounts/testing';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import { InboxContract } from '@aztec/ethereum/contracts';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash, type TxReceipt } from '@aztec/stdlib/tx';

import { type DepositGatewayContract, type OxidePortalContract, TestERC20Abi } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import {
  buildFrozenDepositRefundPortalCalldata,
  buildFrozenNotesRefundPortalCalldata,
  buildUnprocessedDepositRefundPortalCalldata,
} from '@oxide/oxide-client/atlatl/index.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import { getWithdrawAndExecuteContentHash } from '@oxide/oxide-lib/content_hash.js';
import {
  decodePlainWithdrawalPayload,
  encodePlainRelayerPayload,
  encodePlainWithdrawalPayload,
} from '@oxide/oxide-lib/plain_withdrawal.js';
import type { PortalContext, TeeSigner } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import type { GetContractReturnType, Hex } from 'viem';

import { buildInboxSiblingPath } from './inbox_sibling_path.js';
import type { DeployedPortalL1Contracts } from './portal_factory.js';
import { registerTeeSigner } from './register_tee_signer.js';
import type { TeeAttestationChain } from './register_tee_signer.js';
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
      // The funded accounts are v5 genesis `schnorr_initializerless` accounts; deriving their
      // preimage through the constructor-based Schnorr class yields a different address and the
      // TEE rejects the spend.
      initializerless: entry.type === 'schnorr_initializerless',
    });
  };
}

/**
 * Gas limit pinned on single-entry refund batches. Comfortably above the heaviest op — the ZK-proof refunds run a few
 * million gas each. The Portal call then has sufficient gas.
 */

export interface FreezeResult {
  /** Checkpoint at which the portal froze; used to look up the matching archive on the rollup. */
  checkpointNumber: CheckpointNumber;
  /** Archive root the portal captured at freeze time; the refund proof must verify against this. */
  archiveRoot: Fr;
}

/**
 * A single portal instance produced by `PortalFactory.deployPortal(...)`. Bound to one set of L1 contracts
 * (TestERC20 + OxidePortal + FrozenNotes/FrozenDeposit refund verifiers), one L2 `OxideTokenContract`,
 * and one TEE signer; uses the supplied `RollupSetup` for shared rollup/accounts/wallet/aztecNode access.
 */
export class Portal {
  readonly frozenNotesRefundVerifierAddress: EthAddress;
  readonly frozenDepositRefundVerifierAddress: EthAddress;
  readonly unprocessedDepositRefundVerifierAddress: EthAddress;
  readonly portal: OxidePortalContract;
  readonly depositGateway: DepositGatewayContract;
  readonly proverSubsidyManagerAddress: EthAddress;
  readonly token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
  readonly fpcFunderAddress: EthAddress;
  readonly plainWithdrawalExecutorAddress: EthAddress;
  readonly resolveSpendMetadata: SpendMetadataResolver;
  /**
   * Buffer of operations staged by {@link transferOps}/{@link withdrawOps}, to be flushed in one
   * tx by {@link submit}. The buffer is per-portal so a single test can mix calls without a
   * per-batch builder object — call `submit` to drain it.
   */
  private pendingOperations: l2Ops.Operation[] = [];
  private readonly withdrawalPayloads = new Map<string, Buffer>();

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
    this.depositGateway = l1Contracts.depositGateway;
    this.proverSubsidyManagerAddress = l1Contracts.proverSubsidyManagerAddress;
    this.token = l1Contracts.token;
    this.fpcFunderAddress = l1Contracts.fpcFunderAddress;
    this.plainWithdrawalExecutorAddress = l1Contracts.plainWithdrawalExecutorAddress;
    this.resolveSpendMetadata = makeSpendMetadataResolver(rollupSetup.fundedAccounts);
  }

  async deposit(recipient: AztecAddress, amount: bigint, sharedSecretSalt: Fr): Promise<l1Ops.DepositResult> {
    return await l1Ops.deposit(this.portal, { recipient, amount, sharedSecretSalt }, { waitForReceipt: true });
  }

  async storeDeposit(recipient: AztecAddress, amount: bigint, sharedSecretSalt: Fr, inboxIndex: bigint): Promise<void> {
    await this.contract.methods
      .store_deposit(new Fr(inboxIndex), amount, recipient, sharedSecretSalt)
      .simulate({ from: recipient });
  }

  /** L2 -> L2 transfer. Delegates to `oxide-client::l2Ops.submit`. */
  async transfer(from: AztecAddress, to: AztecAddress, amount: bigint): Promise<TxReceipt> {
    const { receipt } = await this.transferOps(from, to, amount).submit(from);
    return receipt;
  }

  /**
   * L2 -> L1 withdraw initiation: burns notes on L2 and emits the L2 -> L1 withdrawal message. The L1
   * finalize step is `completeWithdraw`.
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
    this.pendingOperations.push({
      kind: 'withdraw',
      from,
      executor: this.plainWithdrawalExecutorAddress,
      userPayload: encodePlainWithdrawalPayload({ recipient: l1Recipient, relayerTip: processorTip }),
      amount,
      proverTip,
    });
    return this;
  }

  /**
   * Send everything staged via {@link transferOps}/{@link withdrawOps} as a single tx from
   * `from`, then clear the buffer. Throws if the buffer is empty. The buffer is cleared *before*
   * awaiting the send so a failure doesn't leave stale state that a retry would accidentally
   * double-submit; re-stage explicitly if you want to retry.
   */
  async submit(from: AztecAddress): Promise<l2Ops.SubmitResult> {
    if (this.pendingOperations.length === 0) {
      throw new Error('Portal.submit: no operations staged - call transferOps/withdrawOps first');
    }
    const operations = this.pendingOperations;
    this.pendingOperations = [];
    const result = await l2Ops.submit(this.subCtx(), from, {
      contract: this.contract,
      signer: this.signer,
      operations,
      resolveSpendMetadata: this.resolveSpendMetadata,
      resolveDepositSpendMetadata: async recipient => {
        const { addressPreimage, masterNullifierHidingKey } =
          await this.getFundedAccountsCompleteAddressAndFbsk(recipient);
        return { ownerAddressPreimage: addressPreimage, masterNullifierHidingKey };
      },
      plainWithdrawalExecutor: this.plainWithdrawalExecutorAddress,
      fpcFundingCut: await this.portal.getFpcFundingCut(),
      portalFrozen: await this.portal.isFrozen(),
    });
    for (let withdrawalIndex = 0; withdrawalIndex < result.tokenOperation.withdrawals.length; withdrawalIndex++) {
      const withdrawal = result.tokenOperation.withdrawals[withdrawalIndex];
      const userPayload = result.withdrawalUserPayloads[withdrawalIndex];
      if (!withdrawal || !userPayload) {
        throw new Error(`No user payload for withdrawal index ${withdrawalIndex}.`);
      }
      this.withdrawalPayloads.set(
        this.withdrawalPayloadKey(
          getWithdrawAndExecuteContentHash(
            withdrawal.executor,
            withdrawal.userPayloadHash,
            withdrawal.amount,
            withdrawal.proverTip,
            withdrawal.randomness,
          ),
          withdrawal.userPayloadHash,
        ),
        userPayload,
      );
    }
    return result;
  }

  /** Resolve a retained payload for the withdrawal processor. */
  resolveWithdrawalPayload(contentHash: Fr, userPayloadHash: Fr): Promise<Buffer | undefined> {
    return Promise.resolve(this.withdrawalPayloads.get(this.withdrawalPayloadKey(contentHash, userPayloadHash)));
  }

  /**
   * L1 finalize for the withdraw path, before or after a freeze. Caller MUST have already run
   * `rollupSetup.waitForReceiptProven(initiation.receipt)` so the outbox witness is available.
   */
  async completeWithdraw(initiation: l1Ops.WithdrawInitiation, withdrawalIndex: number): Promise<void> {
    this.assertProverNodeForOutbox('completeWithdraw');
    const userPayload = this.getWithdrawalUserPayload(initiation, withdrawalIndex);
    await l1Ops.withdraw(
      this.l1Ctx(),
      { initiation, withdrawalIndex, userPayload, relayerPayload: this.getRelayerPayload(userPayload) },
      { waitForReceipt: true },
    );
  }

  /**
   * L1 finalize for the normal withdraw path, when the caller only has the burn tx hash. Reads
   * the published-withdrawal log out of the burn tx on L2, looks up the archive containing the
   * burn checkpoint, and submits OxidePortal.withdraw via `l1Ops.withdrawPublished`. Same on-chain
   * effect as `completeWithdraw` but exercises the path a third-party finalizer would use.
   *
   * `signer` defaults to the portal's own signer; pass a {@link registerPeerSigner} result to
   * finalize with a different approved enclave than the one that burned the withdrawal.
   */
  async completeWithdrawPublished(
    initiation: l1Ops.WithdrawInitiation,
    withdrawalIndex: number,
    signer?: TeeSigner,
  ): Promise<void>;
  async completeWithdrawPublished(
    burnTxHash: TxHash,
    withdrawalIndex: number,
    userPayload: Buffer,
    signer?: TeeSigner,
  ): Promise<void>;
  async completeWithdrawPublished(
    initiationOrTxHash: l1Ops.WithdrawInitiation | TxHash,
    withdrawalIndex: number,
    userPayloadOrSigner?: Buffer | TeeSigner,
    suppliedSigner: TeeSigner = this.signer,
  ): Promise<void> {
    this.assertProverNodeForOutbox('completeWithdrawPublished');
    const isInitiation = 'tokenOperation' in initiationOrTxHash;
    const burnTxHash = isInitiation ? initiationOrTxHash.receipt.txHash : initiationOrTxHash;
    const userPayload = isInitiation
      ? this.getWithdrawalUserPayload(initiationOrTxHash, withdrawalIndex)
      : userPayloadOrSigner instanceof Buffer
        ? userPayloadOrSigner
        : undefined;
    if (!userPayload) {
      throw new Error('completeWithdrawPublished requires the exact withdrawal user payload.');
    }
    let signer: TeeSigner;
    if (!isInitiation) {
      signer = suppliedSigner;
    } else if (userPayloadOrSigner instanceof Buffer || userPayloadOrSigner === undefined) {
      signer = this.signer;
    } else {
      signer = userPayloadOrSigner as TeeSigner;
    }
    const burnReceipt = await this.rollupSetup.context.aztecNode.getTxReceipt(burnTxHash);
    const archiveRoot = await this.rollupSetup.getArchiveRootForReceipt(burnReceipt);
    await l1Ops.withdrawPublished(
      this.l1Ctx(signer),
      {
        txHash: burnTxHash,
        archiveRoot,
        withdrawalIndex,
        userPayload,
        relayerPayload: this.getRelayerPayload(userPayload),
      },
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

  /**
   * Freeze the L1 portal: subsequent deposits/spends revert and an refund withdrawal becomes the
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
   * only need the root.
   */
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

  /**
   * Frozen-deposit refund on the (already-frozen) L1 portal. Builds the TEE-signed finalisation
   * + Noir proof for a single L1->L2 deposit that never landed on L2 before freeze and submits
   * `OxidePortal.refundFrozenDeposit` to refund `amount` to `l1Recipient`. Resolves the
   * `l2Recipient`'s address preimage + master fallback secret key from `initialFundedAccounts` for
   * the second-factor Schnorr signature the circuit verifies under `fbpk_m`.
   */
  async refundFrozenDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.getFundedAccountsCompleteAddressAndFbsk(args.l2Recipient);
    await l1Ops.refundFrozenDeposit(
      this.l1Ctx(),
      {
        ...args,
        l2RecipientAddressPreimage: recipient.addressPreimage,
        l2RecipientMasterFallbackSecretKey: recipient.masterFallbackSecretKey,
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
    const recipient = await this.getFundedAccountsCompleteAddressAndFbsk(args.l2Recipient);
    const inbox = this.inboxContract();
    const inboxSiblingPath = await buildInboxSiblingPath(inbox, args.messageLeafIndex);
    await l1Ops.refundUnprocessedDeposit(
      this.l1Ctx(),
      {
        ...args,
        l2RecipientAddressPreimage: recipient.addressPreimage,
        l2RecipientMasterFallbackSecretKey: recipient.masterFallbackSecretKey,
        l2RecipientMasterNullifierHidingKey: recipient.masterNullifierHidingKey,
        inboxSiblingPath,
      },
      { waitForReceipt: true },
    );
  }

  /**
   * Frozen-notes refund sent directly to the Portal.
   */
  async processRefundFrozenNotes(args: {
    owner: AztecAddress;
    l1Recipient: EthAddress;
    notesToRefund: NullificationEffectData[];
    processorTip: bigint;
  }): Promise<void> {
    const request = await buildFrozenNotesRefundPortalCalldata(this.l1Ctx(), {
      ...args,
      resolveSpendMetadata: this.resolveSpendMetadata,
    });
    await this.submitPortalCalldata(request);
  }

  /** Frozen-deposit refund sent directly to the Portal. */
  async processRefundFrozenDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.getFundedAccountsCompleteAddressAndFbsk(args.l2Recipient);
    const request = await buildFrozenDepositRefundPortalCalldata(this.l1Ctx(), {
      ...args,
      l2RecipientAddressPreimage: recipient.addressPreimage,
      l2RecipientMasterFallbackSecretKey: recipient.masterFallbackSecretKey,
      l2RecipientMasterNullifierHidingKey: recipient.masterNullifierHidingKey,
    });
    await this.submitPortalCalldata(request);
  }

  /** Unprocessed-deposit refund sent directly to the Portal. */
  async processRefundUnprocessedDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.getFundedAccountsCompleteAddressAndFbsk(args.l2Recipient);
    const inboxSiblingPath = await buildInboxSiblingPath(this.inboxContract(), args.messageLeafIndex);
    const request = await buildUnprocessedDepositRefundPortalCalldata(this.l1Ctx(), {
      ...args,
      l2RecipientAddressPreimage: recipient.addressPreimage,
      l2RecipientMasterFallbackSecretKey: recipient.masterFallbackSecretKey,
      l2RecipientMasterNullifierHidingKey: recipient.masterNullifierHidingKey,
      inboxSiblingPath,
    });
    await this.submitPortalCalldata(request);
  }

  /** Submit one direct Portal call. A Portal failure reverts the complete transaction. */
  async submitPortalCalldata(portalCalldata: Hex): Promise<void> {
    const l1Client = this.rollupSetup.context.deployL1ContractsValues.l1Client;
    const hash = await l1Client.sendTransaction({
      to: this.portal.address.toString(),
      data: portalCalldata,
    });
    await l1Client.waitForTransactionReceipt({ hash });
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

  private async getFundedAccountsCompleteAddressAndFbsk(l2Recipient: AztecAddress): Promise<{
    addressPreimage: CompleteAddress;
    masterFallbackSecretKey: GrumpkinScalar;
    masterNullifierHidingKey: GrumpkinScalar;
  }> {
    const entry = this.rollupSetup.fundedAccounts.find(a => a.address.equals(l2Recipient));
    if (!entry) {
      throw new Error(`No initialFundedAccounts entry for l2Recipient ${l2Recipient}`);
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
      masterFallbackSecretKey: meta.masterFallbackSecretKey,
      masterNullifierHidingKey: meta.masterNullifierHidingKey,
    };
  }

  /** Read `owner`'s private portal-token balance by simulating `balance_of` as `owner`. */
  async getPrivateBalance(owner: AztecAddress): Promise<bigint> {
    return (await this.contract.methods.balance_of(owner).simulate({ from: owner })).result;
  }

  /** Read the public ERC20 balance of an L1 address. */
  async getPublicTokenBalance(l1Address: EthAddress): Promise<bigint> {
    return (await this.token.read.balanceOf([l1Address.toString()])) as bigint;
  }

  /**
   * Read the L1 portal's underlying ERC20 balance — the total amount currently locked in this portal.
   */
  async getPortalBalance(): Promise<bigint> {
    return (await this.token.read.balanceOf([this.portal.address.toString()])) as bigint;
  }

  // ---------- private helpers ----------

  /** L2SubmitContext shape oxide-client `l2Ops.submit` expects. */
  private subCtx(): l2Ops.L2SubmitContext {
    const { wallet, aztecNode } = this.rollupSetup.context;
    return { wallet, chain: aztecNode };
  }

  /** L1SubmitContext shape oxide-client `l1Ops.*` expects. Defaults to the portal's own signer. */
  private l1Ctx(signer: TeeSigner = this.signer): l1Ops.L1SubmitContext {
    return {
      portal: this.portal,
      chain: this.rollupSetup.context.aztecNode,
      signer,
      l2Token: this.contract.address,
    };
  }

  private getWithdrawalUserPayload(initiation: l1Ops.WithdrawInitiation, withdrawalIndex: number): Buffer {
    const userPayload = initiation.withdrawalUserPayloads[withdrawalIndex];
    if (!userPayload) {
      throw new Error(`No user payload for withdrawal index ${withdrawalIndex}.`);
    }
    return userPayload;
  }

  private getRelayerPayload(userPayload: Buffer): Buffer {
    // The canonical payload pays a direct tip to the L1 account that submits the Portal call.
    const { relayerTip: tip } = decodePlainWithdrawalPayload(userPayload);
    const tipRecipient =
      tip === 0n
        ? EthAddress.ZERO
        : EthAddress.fromString(this.rollupSetup.context.deployL1ContractsValues.l1Client.account.address);
    return encodePlainRelayerPayload({ tipRecipient, subsidyManager: EthAddress.ZERO });
  }

  private withdrawalPayloadKey(contentHash: Fr, userPayloadHash: Fr): string {
    return `${contentHash.toString()}:${userPayloadHash.toString()}`;
  }
}
