// A single bridge instance: one set of L1 contracts (TestERC20 + TEEPortal + EscapeDoorVerifier), one
// L2 `AssertedTokenContract`, and one TEE signer. Token operations delegate to `@oxide/oxide-client/operations`
// so the production wire-up (reset_note_index, strict-mode capsule, BatchCall layout) is what's tested.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { computeL2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import { type Capsule, type TxReceipt } from '@aztec/stdlib/tx';

import { type ResolvedArchive } from '@oxide/oxide-client/archive_resolution.js';
import { buildSeedCapsule } from '@oxide/oxide-client/capsules.js';
import { produceAncestorEffectsHints } from '@oxide/oxide-client/index.js';
import * as ops from '@oxide/oxide-client/operations.js';
import { fetchSignerApprovalWitness } from '@oxide/oxide-client/signer_approval.js';
import type { NullificationEffectData, SpendMetadata } from '@oxide/oxide-client/token_operations_collector.js';
import { computeStealthRecipientHash, getWithdrawContentHash } from '@oxide/tee/oxide/content_hash.js';
import {
  type BridgeContext,
  type ForcedExitFinalizationOutput,
  type SignTokenOperationOutput,
  type TeeSigner,
  type TokenOperation,
} from '@oxide/tee/types.js';

import { type GetContractReturnType, type Hex, parseEventLogs } from 'viem';

import { AssertedTokenContractContract } from '../../artifacts/AssertedTokenContract.js';
import { TEEPortalAbi, TEEPortalEventsAbi, TestERC20Abi } from '../../artifacts/l1_artifacts.js';
import type { DeployedBridgeL1Contracts } from './bridge_factory.js';
import { makeSpendMetadataResolver } from './bridge_helpers.js';
import type { RollupSetup } from './rollup_setup.js';

/** Test-side resolver matching the oxide-client `ops` callback shape. */
export type SpendMetadataResolver = (nullified: NullificationEffectData) => Promise<SpendMetadata>;

export interface DepositResult {
  /** Random secret bound to the L1 stealth-recipient hash; the L2 claim must present the same value. */
  sharedSecret: Fr;
  /** Index of the new L1 -> L2 message leaf (returned by the inbox), required by the L2 `claim` call. */
  messageLeafIndex: bigint;
  /** Hash key the inbox emits in the `Deposit` event; used to wait for indexing and look up the witness. */
  messageKey: Fr;
}

export interface FreezeResult {
  /** Checkpoint at which the portal froze; used to look up the matching archive on the rollup. */
  checkpointNumber: CheckpointNumber;
  /** Archive root the portal captured at freeze time; the escape-door proof must verify against this. */
  archiveRoot: Fr;
}

/**
 * Output of `Bridge.withdraw` (L2->L1 burn): the receipt, the signed `TokenOperation`, and the TEE
 * sign output (whose `exitSignatures[0]` the L1 finalize signs over). Passed back into
 * `completeWithdraw` / `completeFrozenWithdraw` to drive the L1 side of the flow.
 */
export interface WithdrawInitiation {
  receipt: TxReceipt;
  tokenOperation: TokenOperation;
  signOutput: SignTokenOperationOutput;
}

/**
 * A single bridge instance produced by `BridgeFactory.deployBridge(...)`. Bound to one set of L1 contracts
 * (TestERC20 + TEEPortal + EscapeDoorVerifier), one L2 `AssertedTokenContract`, and one TEE signer; uses
 * the supplied `RollupSetup` for shared rollup/accounts/wallet/aztecNode access.
 */
export class Bridge {
  readonly predicateAddress: EthAddress;
  readonly escapeDoorVerifierAddress: EthAddress;
  readonly portal: GetContractReturnType<typeof TEEPortalAbi, ExtendedViemWalletClient>;
  readonly token: GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient>;
  readonly resolveSpendMetadata: SpendMetadataResolver;

  constructor(
    private readonly rollupSetup: RollupSetup,
    l1Contracts: DeployedBridgeL1Contracts,
    /** Deployed L2 token contract bound to the L1 portal. */
    public readonly contract: AssertedTokenContractContract,
    /** Bridge identity bound at signer construction time. */
    public readonly bridgeContext: BridgeContext,
    /** TEE signer paired with the bridge, already registered on L1 and consumed on L2. */
    public readonly signer: TeeSigner,
    /** Aztec address that deployed the L2 contract and consumed the TEE registration. */
    public readonly deployer: AztecAddress,
  ) {
    this.predicateAddress = l1Contracts.predicateAddress;
    this.escapeDoorVerifierAddress = l1Contracts.escapeDoorVerifierAddress;
    this.portal = l1Contracts.portal;
    this.token = l1Contracts.token;
    this.resolveSpendMetadata = makeSpendMetadataResolver(rollupSetup.context.initialFundedAccounts);
  }

  /**
   * L1 deposit: lock `amount` of underlying ERC20 in the portal, addressed (via stealth recipient hash)
   * to `recipient`. The portal mints an inbox L1 -> L2 message; the returned `{ sharedSecret,
   * messageLeafIndex, messageKey }` is what the matching `claim` call needs.
   */
  async deposit(recipient: AztecAddress, amount: bigint, sharedSecret: Fr = Fr.random()): Promise<DepositResult> {
    const { l1Client } = this.rollupSetup.context.deployL1ContractsValues;
    const recipientHash = computeStealthRecipientHash(
      sharedSecret,
      recipient,
      EthAddress.fromString(this.portal.address),
      this.bridgeContext.l1ChainId,
    );
    const txHash = await this.portal.write.deposit([
      `0x${recipientHash.toBuffer().toString('hex')}` as Hex,
      amount,
      '0x',
    ]);
    const receipt = await l1Client.waitForTransactionReceipt({ hash: txHash });
    const event = parseEventLogs({ abi: TEEPortalEventsAbi, eventName: 'Deposit', logs: receipt.logs }).find(
      e => e.address.toLowerCase() === this.portal.address.toLowerCase(),
    );
    if (!event) {
      throw new Error('Could not locate Deposit event in L1 receipt');
    }
    return {
      sharedSecret,
      messageLeafIndex: event.args.index,
      messageKey: Fr.fromHexString(event.args.key),
    };
  }

  /** L2 claim of an L1 -> L2 deposit message. Delegates to `oxide-client::ops.deposit`. */
  async claim(
    recipient: AztecAddress,
    amount: bigint,
    sharedSecret: Fr,
    messageLeafIndex: bigint,
    messageKey: Fr,
  ): Promise<{ receipt: TxReceipt }> {
    return ops.deposit(this.opCtx(), recipient, amount, sharedSecret, messageLeafIndex, messageKey);
  }

  /** L2 -> L2 transfer. Delegates to `oxide-client::ops.transfer`. */
  async transfer(from: AztecAddress, to: AztecAddress, amount: bigint): Promise<{ receipt: TxReceipt }> {
    return ops.transfer(this.opCtx(), from, to, amount, this.resolveSpendMetadata);
  }

  /**
   * L2 -> L1 withdraw initiation: burns notes on L2 and emits the L2 -> L1 exit message. The L1
   * finalize step is `completeWithdraw` (normal) or `completeFrozenWithdraw` (after a freeze).
   * Delegates to `oxide-client::ops.withdraw`.
   */
  async withdraw(from: AztecAddress, l1Recipient: EthAddress, amount: bigint): Promise<WithdrawInitiation> {
    return ops.withdraw(this.opCtx(), from, l1Recipient, amount, this.resolveSpendMetadata);
  }

  /**
   * L1 finalize for the normal (non-frozen) withdraw path: fetches the L2 -> L1 outbox witness,
   * signs the exit finalization, and submits TEEPortal.withdraw.
   * Caller MUST have already run `rollupSetup.waitForReceiptProven(initiation.receipt)` so the withdraw block's archive
   * is committed on L1 — otherwise the outbox witness lookup spins until it times out.
   */
  async completeWithdraw(initiation: WithdrawInitiation, l1Recipient: EthAddress, amount: bigint): Promise<void> {
    const { aztecNode } = this.rollupSetup.context;

    const witness = await this.computeL2ToL1Witness(initiation.receipt, l1Recipient, amount);

    const withdrawBlock = await aztecNode.getBlock(initiation.receipt.blockNumber!);
    if (!withdrawBlock) {
      throw new Error(`Could not fetch withdraw block ${initiation.receipt.blockNumber}`);
    }

    const archive = await this.rollupSetup.ensureArchiveForCheckpoint(withdrawBlock.checkpointNumber);

    const finalization = await this.signWithdrawFinalization(initiation, archive, l1Recipient, amount, false);

    const { l1Client } = this.rollupSetup.context.deployL1ContractsValues;
    await l1Client.waitForTransactionReceipt({
      hash: await this.portal.write.withdraw([
        l1Recipient.toString() as Hex,
        amount,
        BigInt(witness.epochNumber),
        witness.leafIndex,
        witness.siblingPath,
        BigInt(archive.checkpointNumber),
        `0x${finalization.initiationDigest.toString('hex')}` as Hex,
        `0x${finalization.signature.toString('hex')}` as Hex,
      ]),
    });
  }

  /**
   * Freeze the L1 portal: subsequent deposits/claims revert and an escape-door withdrawal becomes the
   * only way out. Returns the freeze archive root the portal captured.
   */
  async freeze(): Promise<Fr> {
    const { l1Client } = this.rollupSetup.context.deployL1ContractsValues;
    await l1Client.waitForTransactionReceipt({ hash: await this.portal.write.freeze() });
    return await this.getFrozenArchiveRoot();
  }

  /** Read the frozen archive root from the portal. */
  async getFrozenArchiveRoot(): Promise<Fr> {
    const root = Fr.fromHexString((await this.portal.read.$freezeArchive()) as Hex);
    if (root.equals(Fr.ZERO)) {
      throw new Error('Bridge not frozen');
    }
    return root;
  }

  /**
   * Read the frozen archive from the portal — it's the rollup's current proven
   * checkpoint at freeze time and what `withdrawFrozenNotes` will verify against.
   */
  async getFrozenArchive(): Promise<ResolvedArchive> {
    const frozenArchiveRoot = await this.getFrozenArchiveRoot();
    const checkpointNumber = CheckpointNumber.fromBigInt((await this.portal.read.$freezeCheckpointNumber()) as bigint);
    const archive = await this.rollupSetup.ensureArchiveForCheckpoint(checkpointNumber);
    if (!archive.root.equals(frozenArchiveRoot)) {
      throw new Error(`Frozen archive ${frozenArchiveRoot} does not match resolved archive ${archive.root}`);
    }
    return archive;
  }

  /**
   * L1 finalize for the frozen withdraw path: assumes `freeze()` has already been called AND that
   * the burn block has been proven (caller is responsible for `rollupSetup.waitForReceiptProven`
   * BEFORE freezing — otherwise the freeze archive won't include the burn). Reads the freeze
   * checkpoint from the portal, signs a frozen-exit finalization against the freeze archive, and
   * submits TEEPortal.withdrawPendingMessage.
   */
  async completeFrozenWithdraw(initiation: WithdrawInitiation, l1Recipient: EthAddress, amount: bigint): Promise<void> {
    const witness = await this.computeL2ToL1Witness(initiation.receipt, l1Recipient, amount);

    const archive = await this.getFrozenArchive();

    const finalization = await this.signWithdrawFinalization(initiation, archive, l1Recipient, amount, true);

    const { l1Client } = this.rollupSetup.context.deployL1ContractsValues;
    await l1Client.waitForTransactionReceipt({
      hash: await this.portal.write.withdrawPendingMessage([
        l1Recipient.toString() as Hex,
        amount,
        BigInt(witness.epochNumber),
        witness.leafIndex,
        witness.siblingPath,
        witness.siblingPath,
        `0x${finalization.initiationDigest.toString('hex')}` as Hex,
        `0x${finalization.signature.toString('hex')}` as Hex,
      ]),
    });
  }

  /**
   * Forced-exit `withdrawFrozenNotes` on the (already-frozen) L1 portal: the verifier checks `proof`
   * against `finalization`'s nullifiers + amount + recipient, the portal recovers the TEE signature
   * from `finalization`, and on success transfers `amount` of underlying ERC20 to `l1Recipient`.
   */
  async withdrawFrozenNotes(
    l1Recipient: EthAddress,
    amount: bigint,
    finalization: ForcedExitFinalizationOutput,
    proof: Buffer,
  ): Promise<void> {
    const { l1Client } = this.rollupSetup.context.deployL1ContractsValues;
    await l1Client.waitForTransactionReceipt({
      hash: await this.portal.write.withdrawFrozenNotes([
        l1Recipient.toString() as Hex,
        amount,
        finalization.nullifiers.map(n => `0x${n.toString('hex')}` as Hex),
        `0x${proof.toString('hex')}` as Hex,
        `0x${finalization.signature.toString('hex')}` as Hex,
      ]),
    });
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
    return (await this.token.read.balanceOf([this.portal.address])) as bigint;
  }

  /**
   * Per-call randomness-seed capsule the L2 contract reads when constructing notes. Public because the
   * escape-door test feeds this into a `withdraw` simulation it drives directly. Delegates to the
   * shared oxide-client helper so test fixtures and production wire-up stay in sync.
   */
  buildSeedCapsule(): Capsule {
    return buildSeedCapsule(this.contract.address);
  }

  // ---------- private helpers ----------

  /** OperationContext shape oxide-client `ops.*` expects. */
  private opCtx() {
    const { wallet, aztecNode } = this.rollupSetup.context;
    return { wallet, node: aztecNode, signer: this.signer, contract: this.contract };
  }

  /** Compute the L2 -> L1 outbox membership witness for a finalised withdraw burn. */
  private async computeL2ToL1Witness(
    receipt: TxReceipt,
    l1Recipient: EthAddress,
    amount: bigint,
  ): Promise<{ epochNumber: bigint; leafIndex: bigint; siblingPath: Hex[] }> {
    const { aztecNode } = this.rollupSetup.context;
    const expectedContent = getWithdrawContentHash(l1Recipient, amount);
    const expectedMessageHash = computeL2ToL1MessageHash({
      l2Sender: this.contract.address,
      l1Recipient: EthAddress.fromString(this.portal.address),
      content: expectedContent,
      rollupVersion: new Fr(this.bridgeContext.rollupVersion),
      chainId: new Fr(this.bridgeContext.l1ChainId),
    });
    const witness = await retryUntil(
      () => computeL2ToL1MembershipWitness(aztecNode, expectedMessageHash, receipt.txHash),
      'membership witness',
      240,
      2,
    );
    if (!witness) {
      throw new Error('L2 -> L1 message not found');
    }
    return {
      epochNumber: BigInt(witness.epochNumber),
      leafIndex: witness.leafIndex,
      siblingPath: witness.siblingPath.toFields().map(field => field.toString() as Hex),
    };
  }

  /**
   * Build the anchor + ancestry-effects witness the TEE signer needs to sign the exit finalization,
   * then sign it (frozen vs normal). Shared between `completeWithdraw` and `completeFrozenWithdraw`.
   */
  private async signWithdrawFinalization(
    initiation: WithdrawInitiation,
    archive: ResolvedArchive,
    l1Recipient: EthAddress,
    amount: bigint,
    frozen: boolean,
  ) {
    const { aztecNode } = this.rollupSetup.context;

    const operationAnchorBlockHash = await initiation.tokenOperation.anchorBlockHeader.hash();
    const archiveAnchorBlockHash = await archive.witnessReferenceBlock.hash();
    const anchorBlockHashMembershipWitness = await aztecNode.getBlockHashMembershipWitness(
      archiveAnchorBlockHash,
      operationAnchorBlockHash,
    );
    if (!anchorBlockHashMembershipWitness) {
      throw new Error(`Operation anchor block ${operationAnchorBlockHash} is not in archive ${archive.root}`);
    }

    const { effects, hints } = await produceAncestorEffectsHints(
      aztecNode,
      initiation.receipt.txHash,
      archiveAnchorBlockHash,
    );

    // The burn tx's block (hints.txBlockHeader) is already authenticated against archive.root by
    // checkAncestorEffectsHintsAtArchiveRoot, so the TEE uses its public data tree root directly.
    const signerApprovalWitness = await fetchSignerApprovalWitness(
      aztecNode,
      this.contract.address,
      this.signer.publicKey.x,
      this.signer.publicKey.y,
      await hints.txBlockHeader.hash(),
    );

    const finalizationInput = {
      archiveRoot: archive.root,
      creationEffects: effects,
      hints,
      signature: initiation.signOutput.exitSignatures[0],
      exit: { l1Recipient, amount },
      anchorBlockHashMembershipWitness,
      signerApprovalWitness,
    };
    return frozen
      ? this.signer.signFrozenExitFinalization(finalizationInput)
      : this.signer.signExitFinalization(finalizationInput);
  }
}
