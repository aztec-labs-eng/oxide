// A single portal instance: one set of L1 contracts (TestERC20 + OxidePortal +
// FrozenNotes/FrozenDeposit refund verifiers), one
// L2 `OxideTokenContract`, and one TEE signer. Token operations delegate to `@oxide/oxide-client/operations`
// so the production wire-up (strict-mode capsule, BatchCall layout) is what's tested.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { TxHash, type TxReceipt } from '@aztec-labs/stdlib/tx';

import {
  type PasskeyTestAccountData,
  buildPasskeyTestSpendMetadata,
} from '@oxide/deploy-lib/passkey_test_account/index.js';
import { type OxidePortalContract, type TeeRegistryContract, TestERC20Abi } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import {
  type PlainExecutorCall,
  buildPlainExecutorCall,
  decodePlainWithdrawalPayload,
  encodePlainRelayerPayload,
  encodePlainWithdrawalPayload,
} from '@oxide/oxide-lib/plain_withdrawal.js';
import type { PortalDomain, TeeSigner } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import type { GetContractReturnType } from 'viem';

import { findPasskeyTestAccount } from '../rollup/passkey_accounts.js';
import type { RollupSetup } from '../rollup/rollup_setup.js';
import { type TeeAttestationChain, registerTeeSigner } from '../tee/register_tee_signer.js';
import type { DeployedPortalL1Contracts } from './portal_factory.js';

/**
 * Build the `(nullified) => SpendMetadata` callback the portal ops + helpers expect. Looks the
 * note's owner up in `accounts` and builds the passkey test account's spend metadata with the
 * nullification effect's `creationTxHash`. Bound to a fixed account list so tests just pass the
 * resolver around without re-doing the lookup boilerplate per call site.
 */
export function makeSpendMetadataResolver(accounts: PasskeyTestAccountData[]): SpendMetadataResolver {
  return nullified =>
    buildPasskeyTestSpendMetadata(findPasskeyTestAccount(accounts, nullified.owner), nullified.creationTxHash);
}

/** The L2 recipient arguments of a deposit refund: the owner handle and its master nullifier hiding key. */
type RefundRecipientArgs = Awaited<ReturnType<RollupSetup['refundRecipient']>>;

/** An L1 deposit into a portal, with the values that a later store or refund of it needs. */
export interface DepositHandle {
  recipient: AztecAddress;
  amount: bigint;
  sharedSecretSalt: Fr;
  messageKey: Fr;
  messageLeafIndex: bigint;
}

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
  readonly teeRegistry: TeeRegistryContract;
  readonly depositSubsidyAddress: EthAddress;
  readonly withdrawalSubsidyAddress: EthAddress;
  readonly proverSubsidyAddress: EthAddress;
  readonly plainWithdrawalExecutorAddress: EthAddress;
  readonly token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
  readonly fpcFunderAddress: EthAddress;
  readonly resolveSpendMetadata: SpendMetadataResolver;
  /**
   * Buffer of operations staged by {@link transferOps}/{@link withdrawOps}, to be flushed in one
   * tx by {@link submit}. The buffer is per-portal so a single test can mix calls without a
   * per-batch builder object — call `submit` to drain it.
   */
  private pendingOperations: l2Ops.Operation[] = [];
  private readonly withdrawalPayloads = new Map<string, { userPayload: Buffer; relayerPayload: Buffer }[]>();

  constructor(
    private readonly rollupSetup: RollupSetup,
    l1Contracts: DeployedPortalL1Contracts,
    /** Deployed L2 token contract bound to the L1 portal. */
    public readonly contract: OxideTokenContract,
    public readonly portalDomain: PortalDomain,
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
    this.teeRegistry = l1Contracts.teeRegistry;
    this.depositSubsidyAddress = l1Contracts.depositSubsidyAddress;
    this.withdrawalSubsidyAddress = l1Contracts.withdrawalSubsidyAddress;
    this.proverSubsidyAddress = l1Contracts.proverSubsidyAddress;
    this.plainWithdrawalExecutorAddress = l1Contracts.plainWithdrawalExecutorAddress;
    this.token = l1Contracts.token;
    this.fpcFunderAddress = l1Contracts.fpcFunderAddress;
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

  /** Deposits `amount` for `recipient` on L1 with a random shared secret salt. */
  async depositFor(recipient: AztecAddress, amount: bigint): Promise<DepositHandle> {
    const sharedSecretSalt = Fr.random();
    const { event } = await this.deposit(recipient, amount, sharedSecretSalt);
    if (!event) {
      throw new Error('Portal.depositFor: the deposit emitted no DepositToAztecPrivate event');
    }
    return { recipient, amount, sharedSecretSalt, messageKey: event.messageKey, messageLeafIndex: event.leafIndex };
  }

  /** Stores `deposit` on L2 so that its recipient can spend it. The deposit message must be consumable. */
  async store(deposit: DepositHandle): Promise<void> {
    await this.storeDeposit(deposit.recipient, deposit.amount, deposit.sharedSecretSalt, deposit.messageLeafIndex);
  }

  /** Deposits `amount` for `recipient`, makes the deposit message consumable, and stores the deposit on L2. */
  async depositAndStore(recipient: AztecAddress, amount: bigint): Promise<DepositHandle> {
    const deposit = await this.depositFor(recipient, amount);
    await this.rollupSetup.makeInboxMessageConsumable(deposit.messageKey);
    await this.store(deposit);
    return deposit;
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
    relayerTip: bigint = 0n,
    proverTip: bigint = 0n,
  ): Promise<l1Ops.WithdrawInitiation> {
    return await this.withdrawOps(from, l1Recipient, amount, relayerTip, proverTip).submit(from);
  }

  // ---------- batch builder: stage ops, then flush with `submit` ----------

  /** Stage an L2 -> L2 transfer onto the pending-ops buffer. Send with {@link submit}. */
  transferOps(from: AztecAddress, to: AztecAddress, amount: bigint): this {
    this.pendingOperations.push({ kind: 'transfer', from, to, amount });
    return this;
  }

  /**
   * Queue prebuilt operations (e.g. `buildSwapOnWithdraw`'s) onto the pending-ops buffer. Send with {@link submit}.
   */
  prebuiltOps(...operations: l2Ops.Operation[]): this {
    this.pendingOperations.push(...operations);
    return this;
  }

  /** Stage an L2 -> L1 withdraw initiation onto the pending-ops buffer. Send with {@link submit}. */
  withdrawOps(
    from: AztecAddress,
    l1Recipient: EthAddress,
    amount: bigint,
    relayerTip: bigint = 0n,
    proverTip: bigint = 0n,
  ): this {
    this.pendingOperations.push({
      kind: 'withdraw',
      from,
      executor: this.plainWithdrawalExecutorAddress,
      userPayload: encodePlainWithdrawalPayload({ recipient: l1Recipient, relayerTip }),
      amount,
      proverTip,
    });
    return this;
  }

  /**
   * Send everything staged via {@link transferOps}/{@link withdrawOps}/{@link prebuiltOps} as a single tx from
   * `from`, then clear the buffer. `teeUnsignedInteractions` are appended after the operation calls and are not
   * covered by the TEE signature. Throws if the buffer is empty. The buffer is cleared *before* awaiting the send
   * so a failure doesn't leave stale state that a retry would accidentally double-submit; re-stage explicitly if
   * you want to retry.
   */
  async submit(
    from: AztecAddress,
    teeUnsignedInteractions?: ContractFunctionInteraction[],
  ): Promise<l2Ops.SubmitResult> {
    if (this.pendingOperations.length === 0) {
      throw new Error('Portal.submit: no operations staged - call transferOps/withdrawOps first');
    }
    const operations = this.pendingOperations;
    this.pendingOperations = [];
    const result = await l2Ops.submit(this.subCtx(), from, {
      contract: this.contract,
      signer: this.signer,
      operations,
      teeUnsignedInteractions,
      resolveSpendMetadata: this.resolveSpendMetadata,
      resolveDepositSpendMetadata: async recipient => {
        const { ownerAddressPreimage, masterNullifierHidingKey } = await this.rollupSetup.spendMetadataFor(
          recipient,
          TxHash.zero(),
        );
        return { ownerAddressPreimage, masterNullifierHidingKey };
      },
      plainWithdrawalExecutor: this.plainWithdrawalExecutorAddress,
      fpcFundingCut: await this.portal.getFpcFundingCut(),
      portalFrozen: !(await this.portal.getFreezeArchive()).equals(Fr.ZERO),
    });
    const payloads = operations
      .filter((operation): operation is Extract<l2Ops.Operation, { kind: 'withdraw' }> => operation.kind === 'withdraw')
      .map(operation => {
        const { relayerTip } = decodePlainWithdrawalPayload(operation.userPayload);
        return {
          userPayload: operation.userPayload,
          relayerPayload: encodePlainRelayerPayload({
            tipRecipient:
              relayerTip === 0n
                ? EthAddress.ZERO
                : EthAddress.fromString(this.rollupSetup.context.deployL1ContractsValues.l1Client.account.address),
            withdrawalSubsidy: EthAddress.ZERO,
          }),
        };
      });
    if (payloads.length > 0) {
      this.withdrawalPayloads.set(result.receipt.txHash.toString(), payloads);
    }
    return result;
  }

  /**
   * L1 finalize for the withdraw path, before or after a freeze. Caller MUST have already run
   * `rollupSetup.waitForReceiptProven(initiation.receipt)` so the outbox witness is available.
   */
  async completeWithdraw(initiation: l1Ops.WithdrawInitiation, withdrawalIndex: number): Promise<void> {
    this.assertProverNodeForOutbox('completeWithdraw');
    await this.landWitnessReferenceBlock(await this.rollupSetup.getArchiveRootForReceipt(initiation.receipt));
    const payloads = this.getWithdrawalPayloads(initiation.receipt.txHash);
    await l1Ops.withdraw(
      this.l1Context(),
      { initiation, withdrawalIndex, ...payloads[withdrawalIndex] },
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
   * `archiveRoot` defaults to the archive of the burn's checkpoint; pass the freeze archive to
   * finalize against it after a freeze.
   */
  async completeWithdrawPublished(
    burnTxHash: TxHash,
    withdrawalIndex: number,
    opts: { signer?: TeeSigner; archiveRoot?: Fr } = {},
  ): Promise<void> {
    this.assertProverNodeForOutbox('completeWithdrawPublished');
    const signer = opts.signer ?? this.signer;
    const archiveRoot =
      opts.archiveRoot ??
      (await this.rollupSetup.getArchiveRootForReceipt(
        await this.rollupSetup.context.aztecNode.getTxReceipt(burnTxHash),
      ));
    await this.landWitnessReferenceBlock(archiveRoot);
    const payloads = this.getWithdrawalPayloads(burnTxHash);
    await l1Ops.withdrawPublished(
      this.l1Context(signer),
      { txHash: burnTxHash, archiveRoot, withdrawalIndex, ...payloads[withdrawalIndex] },
      { waitForReceipt: true },
    );
  }

  private getWithdrawalPayloads(txHash: TxHash): { userPayload: Buffer; relayerPayload: Buffer }[] {
    const payloads = this.withdrawalPayloads.get(txHash.toString());
    if (!payloads) {
      throw new Error(`No withdrawal payloads for ${txHash}`);
    }
    return payloads;
  }

  async registerPeerSigner(): Promise<LocalTeeSigner> {
    const peer = LocalTeeSigner.random(this.portalDomain);
    await registerTeeSigner({
      portal: this.portal,
      teeRegistry: this.teeRegistry,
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
    await this.landWitnessReferenceBlock(await this.getFrozenArchiveRoot());
    return await this.getFrozenArchiveRoot();
  }

  /**
   * The L1 finalizations and refunds read the archive witness at the block after the archive's checkpoint end. A v6
   * node refuses a reference block that it does not hold, so land that block if the chain stopped at the checkpoint
   * end. A-2208 removes the need for this by reading the witness at the archive itself.
   */
  private async landWitnessReferenceBlock(archiveRoot: Fr): Promise<void> {
    const { witnessReferenceBlockNumber } = await resolveArchive(this.rollupSetup.context.aztecNode, archiveRoot);
    if ((await this.rollupSetup.context.aztecNode.getBlockData(witnessReferenceBlockNumber)) === undefined) {
      await this.rollupSetup.advanceL2Block();
    }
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

  /** The notes of `owner` that a frozen-notes refund can take at this portal's freeze archive. */
  async refundableFrozenNotes(owner: AztecAddress): Promise<NullificationEffectData[]> {
    return await getRefundableFrozenNotes(
      this.portal,
      this.contract,
      this.rollupSetup.context.aztecNode,
      owner,
      this.resolveSpendMetadata,
    );
  }

  /** Frozen-notes refund of `owner`'s notes, authorized with the passkey of the funded account at `owner`. */
  async refundFrozenNotes(args: {
    owner: AztecAddress;
    l1Recipient: EthAddress;
    notesToRefund: NullificationEffectData[];
    processorTip?: bigint;
    tipRecipient?: EthAddress;
  }): Promise<void> {
    await l1Ops.refundFrozenNotes(
      this.l1Context(),
      {
        ...args,
        owner: this.rollupSetup.passkeyAccount(args.owner),
        executorCall: this.plainExecutorCall(args),
        resolveSpendMetadata: this.resolveSpendMetadata,
      },
      { waitForReceipt: true },
    );
  }

  /** L1 account the test harness submits from. */
  l1Account(): EthAddress {
    return EthAddress.fromString(this.rollupSetup.context.deployL1ContractsValues.l1Client.account.address);
  }

  private plainExecutorCall(args: {
    l1Recipient: EthAddress;
    processorTip?: bigint;
    tipRecipient?: EthAddress;
  }): PlainExecutorCall {
    return plainExecutorCall(this, args.l1Recipient, {
      relayerTip: args.processorTip,
      tipRecipient: args.tipRecipient,
    });
  }

  /**
   * Frozen-deposit refund on the (already-frozen) L1 portal. Builds the TEE-signed finalisation
   * + Noir proof for a single L1->L2 deposit that never landed on L2 before freeze and submits
   * `OxidePortal.refundFrozenDeposit` to refund `amount` to `l1Recipient`. Resolves the
   * `l2Recipient`'s passkey handle + master nullifier hiding key from the funded accounts; the
   * passkey signs the WebAuthn assertion the circuit verifies.
   */
  async refundFrozenDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    tipRecipient?: EthAddress;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageKey: Fr;
    messageLeafIndex: bigint;
  }): Promise<void> {
    const recipient = await this.rollupSetup.refundRecipient(args.l2Recipient);
    await l1Ops.refundFrozenDeposit(
      this.l1Context(),
      { ...args, ...recipient, executorCall: this.plainExecutorCall(args) },
      { waitForReceipt: true },
    );
  }

  async refundUnprocessedDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip?: bigint;
    tipRecipient?: EthAddress;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
    /** Refund handle to authorize with. Defaults to the passkey handle of the funded account at `l2Recipient`. */
    recipient?: RefundRecipientArgs;
  }): Promise<void> {
    const recipient = args.recipient ?? (await this.rollupSetup.refundRecipient(args.l2Recipient));
    await l1Ops.refundUnprocessedDeposit(
      this.l1Context(),
      { ...args, ...recipient, executorCall: this.plainExecutorCall(args) },
      { waitForReceipt: true },
    );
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
  l1Context(signer: TeeSigner = this.signer): l1Ops.L1SubmitContext {
    return {
      portal: this.portal,
      chain: this.rollupSetup.context.aztecNode,
      signer,
      l2Token: this.contract.address,
    };
  }
}

/**
 * Route a refund through the canonical plain withdrawal executor: it pays `relayerTip` to
 * `tipRecipient` and the remainder to `l1Recipient`. Give `withdrawalSubsidy` to let the executor
 * also collect from that subsidy. A `tipRecipient` that the caller does not give defaults to the
 * submitting L1 account when there is a tip to pay. A subsidy also pays out to the tip recipient,
 * and `WithdrawalSubsidy.paySubsidy` refuses the zero address, so the caller must name the tip
 * recipient when it gives a subsidy.
 */
export function plainExecutorCall(
  portal: Portal,
  l1Recipient: EthAddress,
  opts: { relayerTip?: bigint; tipRecipient?: EthAddress; withdrawalSubsidy?: EthAddress } = {},
): PlainExecutorCall {
  const relayerTip = opts.relayerTip ?? 0n;
  const tipRecipient = opts.tipRecipient ?? (relayerTip > 0n ? portal.l1Account() : EthAddress.ZERO);
  if (opts.withdrawalSubsidy !== undefined && tipRecipient.isZero()) {
    throw new Error('plainExecutorCall: a withdrawal subsidy needs a non-zero tip recipient to pay out to');
  }
  return buildPlainExecutorCall({
    executor: portal.plainWithdrawalExecutorAddress,
    recipient: l1Recipient,
    relayerTip,
    tipRecipient,
    withdrawalSubsidy: opts.withdrawalSubsidy,
  });
}
