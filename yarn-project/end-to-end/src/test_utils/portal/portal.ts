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
import {
  type ExecutorCall,
  type OxidePortalContract,
  type TeeRegistryContract,
  TestERC20Abi,
} from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { type ArchiveRef, resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { portalInboxMessageLog } from '@oxide/oxide-client/l1_to_l2_history.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';
import { signMigrationOf } from '@oxide/oxide-client/sign_migration.js';
import { registerOxideToken } from '@oxide/oxide-client/token.js';
import type { NullificationEffectData, SpendMetadataResolver } from '@oxide/oxide-client/token_operations_collector.js';
import type { WithdrawalFinalizationContext } from '@oxide/oxide-client/utils/withdrawal.js';
import type { WithdrawalInTx } from '@oxide/oxide-client/withdrawal_in_tx.js';
import { type RecoveredWithdrawal, recoverWithdrawals } from '@oxide/oxide-client/withdrawal_recovery.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import type { OxideTokenImmutables } from '@oxide/oxide-lib/token_immutables.js';
import type { EnclaveIdentity, PortalDomain } from '@oxide/oxide-lib/types.js';
import { LocalTeeSigner } from '@oxide/tee-enclave/signer.js';

import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GetContractReturnType } from 'viem';

import { TestWallet } from '../../aztec_e2e/test-wallet/test_wallet.js';
import { makeRollupNonCanonical } from '../rollup/make_rollup_non_canonical.js';
import {
  createFundedPasskeyTestAccounts,
  findPasskeyTestAccount,
  passkeyRefundRecipient,
  passkeySpendMetadata,
} from '../rollup/passkey_accounts.js';
import { type RollupRoot, getArchiveRootForReceipt } from '../rollup/rollup_setup.js';
import { LocalEnclave } from '../tee/local_enclave.js';
import { type TeeAttestationChain, registerTeeSigner } from '../tee/register_tee_signer.js';
import type { DeployedPortalL1Contracts } from './portal_factory.js';
import { installSelfExecutor, selfExecutorCall } from './self_executor.js';

/** How {@link Portal.withdrawOps} pays a withdrawal on L1. */
export interface WithdrawOptions {
  /** What the withdrawal tips the first prover of its epoch. Defaults to 0. */
  proverTip?: bigint;
  /**
   * The executor that the withdrawal pays, and its user payload. Omitted, the withdrawal pays `l1Recipient`, which is
   * its own executor (see `self_executor.ts`).
   */
  executorCall?: Pick<ExecutorCall, 'executor' | 'userPayload'>;
  /** Calls `withdraw_constrained`, which delivers the change note with constrained delivery. */
  constrainedDelivery?: boolean;
}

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
type RefundRecipientArgs = Awaited<ReturnType<typeof passkeyRefundRecipient>>;

/** An L1 deposit into a portal, with the values that a later store or refund of it needs. */
export interface DepositHandle {
  recipient: AztecAddress;
  amount: bigint;
  sharedSecretSalt: Fr;
  messageKey: Fr;
  messageLeafIndex: bigint;
  /** The L1 block of the deposit. The Inbox inserted the deposit message in the same transaction. */
  l1BlockNumber: bigint;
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
  readonly frozenDepositsRefundVerifierAddress: EthAddress;
  readonly unprocessedDepositRefundVerifierAddress: EthAddress;
  readonly portal: OxidePortalContract;
  readonly teeRegistry: TeeRegistryContract;
  readonly token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
  readonly resolveSpendMetadata: SpendMetadataResolver;
  /**
   * Buffer of operations staged by {@link transferOps}/{@link withdrawOps}, to be flushed in one
   * tx by {@link submit}. The buffer is per-portal so a single test can mix calls without a
   * per-batch builder object — call `submit` to drain it.
   */
  private pendingOperations: l2Ops.Operation[] = [];

  constructor(
    private readonly rollupSetup: RollupRoot,
    l1Contracts: DeployedPortalL1Contracts,
    /** Deployed L2 token contract bound to the L1 portal. */
    public readonly contract: OxideTokenContract,
    /** The immutables the token address commits to. A fresh PXE stores them before it syncs the token. */
    private readonly tokenImmutables: OxideTokenImmutables,
    public readonly portalDomain: PortalDomain,
    /** TEE signer paired with the portal, already registered on L1 and consumed on L2. */
    public readonly signer: LocalEnclave,
    /** Aztec address that deployed the L2 contract and consumed the TEE registration. */
    public readonly deployer: AztecAddress,
    /** Cert chain + PCR0 the portal attests against; lets {@link registerPeerSigner} add more peers. */
    private readonly attestation: TeeAttestationChain,
  ) {
    this.frozenNotesRefundVerifierAddress = l1Contracts.frozenNotesRefundVerifierAddress;
    this.frozenDepositsRefundVerifierAddress = l1Contracts.frozenDepositsRefundVerifierAddress;
    this.unprocessedDepositRefundVerifierAddress = l1Contracts.unprocessedDepositRefundVerifierAddress;
    this.portal = l1Contracts.portal;
    this.teeRegistry = l1Contracts.teeRegistry;
    this.token = l1Contracts.token;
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
    const { event, receipt } = await this.deposit(recipient, amount, sharedSecretSalt);
    if (!event) {
      throw new Error('Portal.depositFor: the deposit emitted no DepositToAztecPrivate event');
    }
    return {
      recipient,
      amount,
      sharedSecretSalt,
      messageKey: event.messageKey,
      messageLeafIndex: event.leafIndex,
      l1BlockNumber: receipt!.blockNumber,
    };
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
   * L2 -> L1 withdraw initiation: spends notes on L2 and emits the L2 -> L1 withdrawal message. The L1
   * finalize step is `finalizeWithdrawal`.
   */
  async withdraw(
    from: AztecAddress,
    l1Recipient: EthAddress,
    amount: bigint,
    opts: WithdrawOptions = {},
  ): Promise<l2Ops.SubmitResult> {
    return await this.withdrawOps(from, l1Recipient, amount, opts).submit(from);
  }

  // ---------- batch builder: stage ops, then flush with `submit` ----------

  /** Stage an L2 -> L2 transfer onto the pending-ops buffer. Send with {@link submit}. */
  transferOps(from: AztecAddress, to: AztecAddress, amount: bigint): this {
    this.pendingOperations.push({ kind: 'transfer', from, to, amount });
    return this;
  }

  /** Queue prebuilt operations onto the pending-ops buffer. Send with {@link submit}. */
  prebuiltOps(...operations: l2Ops.Operation[]): this {
    this.pendingOperations.push(...operations);
    return this;
  }

  /** Stage an L2 -> L1 withdraw initiation onto the pending-ops buffer. Send with {@link submit}. */
  withdrawOps(
    from: AztecAddress,
    l1Recipient: EthAddress,
    amount: bigint,
    { proverTip = 0n, executorCall, constrainedDelivery }: WithdrawOptions = {},
  ): this {
    const { executor, userPayload } = executorCall ?? selfExecutorCall(l1Recipient);
    this.pendingOperations.push({
      kind: 'withdraw',
      from,
      executor,
      userPayload,
      amount,
      proverTip,
      constrainedDelivery,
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
    return await l2Ops.submit(this.subCtx(), from, {
      contract: this.contract,
      signer: this.signer,
      operations,
      teeUnsignedInteractions,
      resolveSpendMetadata: this.resolveSpendMetadata,
      resolveDepositSpendMetadata: async recipient => {
        const { ownerAddressPreimage, masterNullifierHidingKey } = await passkeySpendMetadata(
          this.rollupSetup.fundedAccounts,
          recipient,
          TxHash.zero(),
        );
        return { ownerAddressPreimage, masterNullifierHidingKey };
      },
    });
  }

  /**
   * L1 finalize for the withdraw path, before or after a freeze, from the withdrawals `submit` returned. Caller MUST
   * have already run `rollupSetup.waitForReceiptProven(initiation.receipt)` so the outbox witness is available.
   *
   * `signer` defaults to the portal's own signer; pass a {@link registerPeerSigner} result to finalize with a
   * different approved enclave than the one that signed the withdrawal initiation. `archiveRoot` defaults to the
   * archive of the initiation's checkpoint; pass the freeze archive to finalize against it after a freeze.
   * `relayerPayload` finalizes through the withdrawal's executor with that relayer payload. Omitted, the executor is
   * the withdrawal's recipient (see `self_executor.ts`).
   */
  async finalizeWithdrawal(
    initiation: l2Ops.SubmitResult,
    withdrawalIndex: number,
    opts: { signer?: LocalEnclave; archiveRoot?: Fr; relayerPayload?: Buffer } = {},
  ): Promise<void> {
    await this.finalize(initiation.withdrawals[withdrawalIndex], opts);
  }

  /**
   * L1 finalize from the owner's own recovery data: a fresh PXE restores `owner`'s account, reconstructs the only
   * withdrawal of `initiationTxHash` from its encrypted `WithdrawalRecoveryChunk` events, and finalizes it. Uses
   * nothing the initiating wallet kept.
   */
  async finalizeRecoveredWithdrawal(owner: AztecAddress, initiationTxHash: TxHash): Promise<void> {
    const withdrawals = await this.recoverWithdrawals(owner, initiationTxHash);
    if (withdrawals.length !== 1) {
      throw new Error(`Expected 1 recovered withdrawal in ${initiationTxHash}, found ${withdrawals.length}`);
    }
    await this.finalize(withdrawals[0]);
  }

  /** Restore `owner` into a fresh PXE and reconstruct its withdrawals of one tx. */
  async recoverWithdrawals(owner: AztecAddress, txHash: TxHash): Promise<RecoveredWithdrawal[]> {
    const { aztecNode } = this.rollupSetup.context;
    const wallet = await TestWallet.create(aztecNode, {
      dataDirectory: path.join(tmpdir(), `oxide-recovery-${randomBytes(8).toString('hex')}`),
    });
    try {
      await createFundedPasskeyTestAccounts(wallet, [findPasskeyTestAccount(this.rollupSetup.fundedAccounts, owner)]);
      await registerOxideToken(wallet, this.tokenImmutables, this.contract.address);
      const { withdrawals, failures } = await recoverWithdrawals({
        wallet,
        chain: aztecNode,
        portal: this.portalDomain,
        owner,
        recoveryEventMetadata: OxideTokenContract.events.WithdrawalRecoveryChunk,
        filter: { txHash },
      });
      if (failures.length > 0) {
        throw new Error(`Withdrawal recovery failed: ${failures.map(f => f.reason).join('; ')}`);
      }
      return withdrawals;
    } finally {
      await wallet.stop();
    }
  }

  /**
   * Restores `owner` into a fresh PXE with this token registered. The caller stops the wallet. The wallet knows only
   * what it finds onchain, so it tests discovery independently of the shared wallet.
   */
  async restoreInFreshWallet(owner: AztecAddress, opts: { proverEnabled?: boolean } = {}): Promise<TestWallet> {
    const wallet = await TestWallet.create(this.rollupSetup.context.aztecNode, {
      dataDirectory: path.join(tmpdir(), `oxide-fresh-${randomBytes(8).toString('hex')}`),
      proverEnabled: opts.proverEnabled ?? false,
    });
    await createFundedPasskeyTestAccounts(wallet, [findPasskeyTestAccount(this.rollupSetup.fundedAccounts, owner)]);
    await registerOxideToken(wallet, this.tokenImmutables, this.contract.address);
    return wallet;
  }

  /** Like {@link submit}, but through `wallet` and with explicit operations. */
  async submitIn(wallet: TestWallet, from: AztecAddress, operations: l2Ops.Operation[]): Promise<l2Ops.SubmitResult> {
    return await l2Ops.submit({ wallet, chain: this.rollupSetup.context.aztecNode }, from, {
      contract: OxideTokenContract.at(this.contract.address, wallet),
      signer: this.signer,
      operations,
      resolveSpendMetadata: this.resolveSpendMetadata,
      resolveDepositSpendMetadata: async recipient => {
        const { ownerAddressPreimage, masterNullifierHidingKey } = await passkeySpendMetadata(
          this.rollupSetup.fundedAccounts,
          recipient,
          TxHash.zero(),
        );
        return { ownerAddressPreimage, masterNullifierHidingKey };
      },
    });
  }

  private async finalize(
    withdrawal: WithdrawalInTx,
    opts: { signer?: LocalEnclave; archiveRoot?: Fr; relayerPayload?: Buffer } = {},
  ): Promise<void> {
    this.rollupSetup.assertSettlesOutbox();
    const archiveRoot =
      opts.archiveRoot ??
      (await getArchiveRootForReceipt(
        this.rollupSetup,
        await this.rollupSetup.context.aztecNode.getTxReceipt(withdrawal.txHash),
      ));
    if (opts.relayerPayload === undefined) {
      await installSelfExecutor(this.rollupSetup.context.cheatCodes.eth, withdrawal.finalizationData.executor);
    }
    await l1Ops.withdraw(
      this.l1Context(opts.signer ?? this.signer),
      { withdrawal, archiveRoot, relayerPayload: opts.relayerPayload ?? Buffer.alloc(0) },
      { waitForReceipt: true },
    );
  }

  async registerPeerSigner(): Promise<LocalEnclave> {
    const peer = LocalTeeSigner.random(this.portalDomain);
    const registrationLeafIndex = await this.registerPeerKeys(peer);
    return new LocalEnclave(peer, registrationLeafIndex);
  }

  /**
   * Registers the public keys of a signer that another party holds, against this portal's cert chain. Returns the
   * `TeeRegistry` registration leaf index.
   */
  async registerPeerKeys(signer: Omit<EnclaveIdentity, 'ethAddress'>): Promise<bigint> {
    return await registerTeeSigner({
      teeRegistry: this.teeRegistry,
      rollupSetup: this.rollupSetup,
      attestation: this.attestation,
      // A spread drops getters, such as LocalTeeSigner's encryptionPublicKey, so each key is named.
      signer: {
        publicKey: signer.publicKey,
        encryptionPublicKey: signer.encryptionPublicKey,
        ethAddress: ethAddressFromSecpPublicKey(signer.publicKey),
      },
    });
  }

  /**
   * Freeze the L1 portal: subsequent deposits/spends revert and an refund withdrawal becomes the
   * only way out. Returns the freeze archive root the portal captured.
   */
  async freeze(): Promise<Fr> {
    await makeRollupNonCanonical(this.rollupSetup);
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

  /**
   * Frozen-notes refund of `owner`'s notes, authorized with the passkey of the funded account at `owner`. Each refund
   * pays through its `executorCall`, or, omitted, through {@link executorCallTo} its `l1Recipient`.
   */
  async refundFrozenNotes(args: {
    owner: AztecAddress;
    l1Recipient: EthAddress;
    notesToRefund: NullificationEffectData[];
    executorCall?: ExecutorCall;
  }): Promise<void> {
    const owner = findPasskeyTestAccount(this.rollupSetup.fundedAccounts, args.owner).account;
    const executorCall = args.executorCall ?? (await this.executorCallTo(args.l1Recipient));
    await l1Ops.refundFrozenNotes(
      this.l1Context(),
      {
        ...args,
        owner,
        executorCall,
        resolveSpendMetadata: this.resolveSpendMetadata,
        migrationSignature: await signMigrationOf(owner, executorCall),
      },
      { waitForReceipt: true },
    );
  }

  /**
   * The executor call of a refund that pays `l1Recipient`. The recipient is its own executor, so this puts the code
   * of one (see `self_executor.ts`) at the recipient's address.
   */
  async executorCallTo(l1Recipient: EthAddress): Promise<ExecutorCall> {
    await installSelfExecutor(this.rollupSetup.context.cheatCodes.eth, l1Recipient);
    return selfExecutorCall(l1Recipient);
  }

  /**
   * Frozen-deposit refund on the (already-frozen) L1 portal of up to `MAX_FROZEN_DEPOSITS_PER_REFUND` L1->L2 deposits
   * to one `l2Recipient` that never landed on L2 before freeze. Builds the TEE-signed finalisation + Noir proof and
   * submits `OxidePortal.refundFrozenDeposits` in one L1 transaction, which pays the sum of the deposit amounts to
   * `l1Recipient`. Resolves the `l2Recipient`'s passkey handle + master nullifier hiding key from the funded accounts;
   * the passkey signs the WebAuthn assertion the circuit verifies.
   */
  async refundFrozenDeposits(args: {
    l1Recipient: EthAddress;
    l2Recipient: AztecAddress;
    deposits: Pick<DepositHandle, 'amount' | 'sharedSecretSalt' | 'messageKey' | 'messageLeafIndex'>[];
    executorCall?: ExecutorCall;
  }): Promise<void> {
    const recipient = await passkeyRefundRecipient(this.rollupSetup.fundedAccounts, args.l2Recipient);
    const executorCall = args.executorCall ?? (await this.executorCallTo(args.l1Recipient));
    await l1Ops.refundFrozenDeposits(
      this.l1Context(),
      {
        ...recipient,
        executorCall,
        deposits: args.deposits.map(({ amount, sharedSecretSalt, messageKey, messageLeafIndex }) => ({
          amount,
          sharedSecretSalt,
          messageKey,
          messageLeafIndex,
        })),
        migrationSignature: await signMigrationOf(recipient.l2Recipient, executorCall),
      },
      { waitForReceipt: true },
    );
  }

  async refundUnprocessedDeposit(args: {
    l1Recipient: EthAddress;
    amount: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    messageLeafIndex: bigint;
    /** Refund handle to authorize with. Defaults to the passkey handle of the funded account at `l2Recipient`. */
    recipient?: RefundRecipientArgs;
    executorCall?: ExecutorCall;
  }): Promise<void> {
    const recipient =
      args.recipient ?? (await passkeyRefundRecipient(this.rollupSetup.fundedAccounts, args.l2Recipient));
    const executorCall = args.executorCall ?? (await this.executorCallTo(args.l1Recipient));
    await l1Ops.refundUnprocessedDeposit(
      this.l1Context(),
      {
        ...args,
        ...recipient,
        executorCall,
        migrationSignature: await signMigrationOf(recipient.l2Recipient, executorCall),
      },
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

  /**
   * L1SubmitContext shape oxide-client `l1Ops.*` expects, with the Inbox messages a withdrawal finalization reads.
   * Defaults to the portal's own signer.
   */
  l1Context(
    signer: LocalEnclave = this.signer,
  ): l1Ops.L1SubmitContext & Pick<WithdrawalFinalizationContext, 'l1ToL2Messages'> {
    return {
      portal: this.portal,
      chain: this.rollupSetup.context.aztecNode,
      signer,
      l2Token: this.contract.address,
      l1ToL2Messages: portalInboxMessageLog(this.portal),
    };
  }
}
