import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT, MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec/constants';
import { Buffer32 } from '@aztec/foundation/buffer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { MembershipWitness } from '@aztec/foundation/trees';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { computeNoteHashNonce, computeUniqueNoteHash } from '@aztec/stdlib/hash';
import { type PublicKey, computeAddress, derivePublicKeyFromSecretKey, hashPublicKey } from '@aztec/stdlib/keys';
import type { NullifierMembershipWitness, PublicDataWitness } from '@aztec/stdlib/trees';
import type { BlockHeader, TxEffect } from '@aztec/stdlib/tx';

import { type Constrained, derive, publicInput } from '@oxide/oxide-lib/constrained.js';
import {
  extractMetadata,
  extractRequiredNullifiers,
  extractTeeNotes,
  extractWithdrawalMessageHashes,
} from '@oxide/oxide-lib/da_extractors.js';
import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';
import {
  computeNoteNullifier,
  computeSignerApprovalLeafSlot,
  computeSiloedNoteHash,
  computeWithdrawMessageHash,
} from '@oxide/oxide-lib/hash.js';
import {
  assertBlockHeaderIsFrozenArchiveTip,
  verifyArchiveMembership,
  verifyL1ToL2MessageMembership,
  verifyNullifierNonMembership,
  verifyPublicDataMembership,
} from '@oxide/oxide-lib/membership.js';
import { MAX_FROZEN_NOTES_PER_REFUND, TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';
import {
  computeFrozenDepositRefundAuthMessage,
  computeFrozenNotesRefundAuthMessage,
  computeUnprocessedDepositRefundAuthMessage,
  verifyGrumpkinPoseidonSignature,
} from '@oxide/oxide-lib/refund_auth.js';
import {
  type DepositClaim,
  FrozenDepositRefundFinalizationInput,
  FrozenDepositRefundFinalizationOutput,
  FrozenNotesRefundFinalizationInput,
  FrozenNotesRefundFinalizationOutput,
  type K1NoteSignature,
  type OutboxWithdrawal,
  P256PublicKey,
  PortalContext,
  type SecpPublicKey,
  SignTokenOperationOutput,
  type SpendValidationData,
  type TEEMetadata,
  type TeeSigner,
  TokenOperation,
  UnprocessedDepositRefundFinalizationInput,
  UnprocessedDepositRefundFinalizationOutput,
  WithdrawalFinalizationInput,
  WithdrawalFinalizationOutput,
  splitSecpCoord,
} from '@oxide/oxide-lib/types.js';

import {
  buildFrozenDepositRefundFinalDigest,
  buildFrozenNotesRefundFinalDigest,
  buildNoteOperationDigest,
  buildUnprocessedDepositRefundFinalDigest,
  buildWithdrawalFinalDigest,
  buildWithdrawalOperationDigest,
} from './digest.js';
import { Secp256k1Signer, publicKeyFromPrivateKey, verifyEcdsa } from './libsecp256k1_signer.js';
import { verifyAndDecodeArchivedTxEffects, verifyAndDecodeTxEffectsAtAnchor } from './verify_and_decode_tx_effects.js';

/** Convert an ECDSA `(r, s)` pair into the 128-bit field-half shape the L2 contract reads from a capsule. */
export function k1SignatureToK1NoteSignature(signature: { r: Buffer32; s: Buffer32 }): K1NoteSignature {
  const { hi: rHi, lo: rLo } = splitSecpCoord(signature.r);
  const { hi: sHi, lo: sLo } = splitSecpCoord(signature.s);
  return { rHi, rLo, sHi, sLo };
}

/** Inverse of `k1SignatureToK1NoteSignature`. */
export function k1NoteSignatureToRS(sig: K1NoteSignature): { r: Buffer32; s: Buffer32 } {
  return { r: joinHalves(sig.rHi, sig.rLo), s: joinHalves(sig.sHi, sig.sLo) };
}

function joinHalves(hi: Fr, lo: Fr): Buffer32 {
  const hiBuf = hi.toBuffer().subarray(16, 32);
  const loBuf = lo.toBuffer().subarray(16, 32);
  return Buffer32.fromBuffer(Buffer.concat([hiBuf, loBuf]));
}

function splitPubKeyBytes(privateKey: Buffer32): SecpPublicKey {
  // `publicKeyFromPrivateKey` returns the 65-byte uncompressed pubkey (`0x04 || X(32) || Y(32)`).
  const full = publicKeyFromPrivateKey(privateKey.buffer);
  return {
    x: Buffer32.fromBuffer(full.subarray(1, 33)),
    y: Buffer32.fromBuffer(full.subarray(33, 65)),
  };
}

/** Unconstrained counterpart of Noir's `k1_verify::safe_verify_signature`. */
function verifyK1NoteSignature(signature: K1NoteSignature, digest: Fr, publicKey: SecpPublicKey): boolean {
  const { r, s } = k1NoteSignatureToRS(signature);
  const rs = Buffer.concat([r.toBuffer(), s.toBuffer()]);
  const pub = Buffer.concat([Buffer.from([0x04]), publicKey.x.toBuffer(), publicKey.y.toBuffer()]);
  return verifyEcdsa(rs, digest.toBuffer(), pub);
}

export class LocalTeeSigner implements TeeSigner {
  public readonly publicKey: SecpPublicKey;
  private readonly ecdsaSigner: Secp256k1Signer;

  constructor(
    private readonly privateKey: Buffer32,
    private readonly portalContext: PortalContext,
  ) {
    this.ecdsaSigner = new Secp256k1Signer(privateKey);
    this.publicKey = splitPubKeyBytes(privateKey);
  }

  get ethAddress(): EthAddress {
    return this.ecdsaSigner.address;
  }

  /** Always zero: this signer holds no encryption keypair. `EnclaveSession` owns the enclave's real P-256 keypair
   *  and publishes it in `user_data` without going through here. */
  get encryptionPublicKey(): P256PublicKey {
    return P256PublicKey.fromCoordinates({ x: Buffer32.ZERO, y: Buffer32.ZERO });
  }

  get tokenAddress(): AztecAddress {
    return this.portalContext.l2Portal;
  }

  static random(portalContext: PortalContext): LocalTeeSigner {
    return new LocalTeeSigner(Buffer32.random(), portalContext);
  }

  /** Rebinds the same key material to another portal, so one TEE identity can be registered on several portals. */
  withPortalContext(portalContext: PortalContext): LocalTeeSigner {
    return new LocalTeeSigner(this.privateKey, portalContext);
  }

  private async validateOwnerPreimage(owner: AztecAddress, ownerAddressPreimage: CompleteAddress): Promise<void> {
    const derivedOwner = await computeAddress(ownerAddressPreimage.publicKeys, ownerAddressPreimage.partialAddress);
    if (!derivedOwner.equals(owner)) {
      throw new Error(`Owner address preimage does not match note owner: expected ${owner}, rederived ${derivedOwner}`);
    }
  }

  private async validateMasterNullifierHidingKey(
    masterNullifierHidingKey: GrumpkinScalar,
    ownerAddressPreimage: CompleteAddress,
  ): Promise<void> {
    const derivedNpk = await derivePublicKeyFromSecretKey(masterNullifierHidingKey);
    const derivedNpkHash = await hashPublicKey(derivedNpk);
    const committedNpkHash = ownerAddressPreimage.publicKeys.npkMHash;
    if (!derivedNpkHash.equals(committedNpkHash)) {
      throw new Error(
        `Master nullifier hiding key does not hash to the npk_m_hash committed to by ${committedNpkHash}`,
      );
    }
  }

  // Checks the tpkM is committed to in the address preimage.
  private async validateTpkM(tpkM: PublicKey, ownerAddressPreimage: CompleteAddress): Promise<void> {
    const expectedTpkMHash = ownerAddressPreimage.publicKeys.tpkMHash;
    const actualTpkMHash = await hashPublicKey(tpkM);
    if (!actualTpkMHash.equals(expectedTpkMHash)) {
      throw new Error(`tpk_m does not hash to its address-bound tpk_m_hash`);
    }
  }

  /**
   * Validates the spend's anchor block hash either equals the operation's anchor block hash or sits in that block's
   * archive. Mirrors `validate_anchor_block_hash_in_the_past`.
   */
  private async validateSpendAnchorBlockHash(
    spendAnchorBlockHash: BlockHash,
    operationAnchorBlockHeader: Constrained<BlockHeader>,
    membershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>,
  ): Promise<void> {
    const operationAnchorHash = await operationAnchorBlockHeader.hash();
    if (operationAnchorHash.equals(spendAnchorBlockHash)) {
      return;
    }
    await verifyArchiveMembership(
      spendAnchorBlockHash,
      membershipWitness,
      derive(operationAnchorBlockHeader, h => h.lastArchive.root),
    );
  }

  /** Verifies the signer pubkey carried in `metadata` is approved in the token's `approved_signers` map. */
  private async validateSignerApproval(
    metadata: TEEMetadata,
    witness: PublicDataWitness,
    publicDataTreeRoot: Constrained<Fr>,
  ): Promise<void> {
    const expectedLeafSlot = await computeSignerApprovalLeafSlot(this.tokenAddress, metadata.publicKey());

    const { leaf } = witness.leafPreimage;
    if (!leaf.slot.equals(expectedLeafSlot)) {
      throw new Error(
        `Signer approval witness slot mismatch: expected ${expectedLeafSlot}, got ${leaf.slot}` +
          ` (signer pubkey x=${metadata.pubKeyXHi}|${metadata.pubKeyXLo}, y=${metadata.pubKeyYHi}|${metadata.pubKeyYLo})`,
      );
    }
    if (!leaf.value.equals(new Fr(1n))) {
      throw new Error(
        `Signer pubkey x=${metadata.pubKeyXHi}|${metadata.pubKeyXLo}, y=${metadata.pubKeyYHi}|${metadata.pubKeyYLo}` +
          ` is not approved (approved_signers value=${leaf.value})`,
      );
    }

    await verifyPublicDataMembership(witness, publicDataTreeRoot);
  }

  private async validateSiloedVsUniqueNoteHash(siloedNoteHash: Fr, creationEffects: TxEffect): Promise<Fr> {
    const firstNullifier = creationEffects.nullifiers[0];
    let foundUniqueNoteHash = undefined;
    for (let i = 0; i < creationEffects.noteHashes.length; i++) {
      const nonceForI = await computeNoteHashNonce(firstNullifier, i);
      const uniqueNoteHash = await computeUniqueNoteHash(nonceForI, siloedNoteHash);
      if (uniqueNoteHash.equals(creationEffects.noteHashes[i])) {
        if (foundUniqueNoteHash !== undefined) {
          throw new Error(`Multiple unique note hashes found for siloed note hash ${siloedNoteHash}`);
        }
        foundUniqueNoteHash = uniqueNoteHash;
      }
    }

    if (foundUniqueNoteHash === undefined) {
      throw new Error(`Unique note hash not found for siloed note hash ${siloedNoteHash}`);
    }

    return foundUniqueNoteHash;
  }

  private validateRequiredNullifiers(requiredNullifiers: Fr[], creationEffects: TxEffect): void {
    for (const requiredNullifier of requiredNullifiers) {
      if (!creationEffects.nullifiers.some(effectedNullifier => effectedNullifier.equals(requiredNullifier))) {
        throw new Error(`Required nullifier ${requiredNullifier} not found in creation effects`);
      }
    }
  }

  private validateSiloedNoteHashInTeeNotes(siloedNoteHash: Fr, teeNotes: Fr[]): void {
    if (teeNotes.filter(teeNote => teeNote.equals(siloedNoteHash)).length !== 1) {
      throw new Error(`Siloed note hash ${siloedNoteHash} not found once in tee notes`);
    }
  }

  /** Validates that every withdrawal message hash appears as an L2->L1 message in the given tx's effects. */
  private validateWithdrawalMessageHashesInL2ToL1Msgs(withdrawalMessageHashes: Fr[], creationEffects: TxEffect): void {
    for (const withdrawalMessageHash of withdrawalMessageHashes) {
      if (!creationEffects.l2ToL1Msgs.some(msg => msg.equals(withdrawalMessageHash))) {
        throw new Error(
          `Attested withdrawal message hash ${withdrawalMessageHash} not found in creation tx l2ToL1Msgs`,
        );
      }
    }
  }

  /** Validates the claimed deposits and returns their message nullifiers and total amount. */
  private async validateDeposits(
    deposits: DepositClaim[],
    anchorBlockHeader: Constrained<BlockHeader>,
  ): Promise<{ depositMessageNullifiers: Fr[]; amountDeposited: bigint }> {
    if (deposits.length === 0) {
      return { depositMessageNullifiers: [], amountDeposited: 0n };
    }
    const portal = this.portalContext;
    const l1ToL2Root = derive(anchorBlockHeader, h => h.state.l1ToL2MessageTree.root);

    const depositMessageNullifiers: Fr[] = [];
    let amountDeposited = 0n;

    for (const deposit of deposits) {
      const preimage = {
        sharedSecretSalt: deposit.sharedSecretSalt,
        recipient: deposit.recipient,
        amount: deposit.amount,
        messageLeafIndex: new Fr(deposit.messageLeafIndex),
      };
      const messageHash = await computeDepositMessageHash(portal, preimage);

      const witness = new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, deposit.messageLeafIndex, deposit.siblingPath);
      await verifyL1ToL2MessageMembership(messageHash, witness, l1ToL2Root);

      await this.validateOwnerPreimage(deposit.recipient, deposit.recipientAddressPreimage);
      await this.validateMasterNullifierHidingKey(deposit.masterNullifierHidingKey, deposit.recipientAddressPreimage);

      const nullifier = await computeSiloedDepositMessageNullifier(
        portal.l2Portal,
        messageHash,
        deposit.masterNullifierHidingKey,
      );
      depositMessageNullifiers.push(nullifier);
      amountDeposited += deposit.amount;
    }

    return { depositMessageNullifiers, amountDeposited };
  }

  /** Validates the requested withdrawals and returns their L2->L1 message hashes and total amount. */
  private validateWithdrawals(withdrawals: OutboxWithdrawal[]): {
    withdrawalMessageHashes: Fr[];
    amountWithdrawn: bigint;
  } {
    if (withdrawals.length === 0) {
      return { withdrawalMessageHashes: [], amountWithdrawn: 0n };
    }
    if (withdrawals.length > MAX_L2_TO_L1_MSGS_PER_TX) {
      throw new Error(`Too many withdrawals: got ${withdrawals.length}, max ${MAX_L2_TO_L1_MSGS_PER_TX}`);
    }
    const portal = this.portalContext;

    const withdrawalMessageHashes: Fr[] = [];
    let amountWithdrawn = 0n;
    for (const withdrawal of withdrawals) {
      if (withdrawal.l1Recipient.isZero()) {
        throw new Error('Withdrawal l1Recipient is the zero address');
      }
      if (withdrawal.amount > TX_AMOUNT_CAP) {
        throw new Error(`Individual withdrawal amount ${withdrawal.amount} exceeds cap ${TX_AMOUNT_CAP}`);
      }
      withdrawalMessageHashes.push(computeWithdrawMessageHash(portal, withdrawal));
      amountWithdrawn += withdrawal.amount;
    }
    return { withdrawalMessageHashes, amountWithdrawn };
  }

  private async validateSpends(
    spentNotes: SpendValidationData[],
    anchorBlockHeader: Constrained<BlockHeader>,
  ): Promise<{
    requiredNullifiers: Fr[];
    uniqueNoteHashes: Fr[];
    amountSpent: bigint;
  }> {
    const localNullifierSet = new Set<bigint>();
    const requiredNullifiers: Fr[] = [];
    const uniqueNoteHashes: Fr[] = [];
    let amountSpent = 0n;

    for (const spend of spentNotes) {
      await this.validateOwnerPreimage(spend.note.owner, spend.ownerAddressPreimage);
      await this.validateMasterNullifierHidingKey(spend.masterNullifierHidingKey, spend.ownerAddressPreimage);

      const siloedNoteHash = await computeSiloedNoteHash({ ...spend.note, l2Portal: this.tokenAddress });

      const creationEffects = await verifyAndDecodeTxEffectsAtAnchor(spend.hints, anchorBlockHeader);

      const uniqueNoteHash = await this.validateSiloedVsUniqueNoteHash(siloedNoteHash, creationEffects);

      const creationTeeNotes = await extractTeeNotes(creationEffects, this.tokenAddress);
      this.validateSiloedNoteHashInTeeNotes(siloedNoteHash, creationTeeNotes);

      const creationRequiredNullifiers = await extractRequiredNullifiers(creationEffects, this.tokenAddress);
      this.validateRequiredNullifiers(creationRequiredNullifiers, creationEffects);

      const creationWithdrawalMessageHashes = await extractWithdrawalMessageHashes(creationEffects, this.tokenAddress);
      // Catches a phantom withdrawal attested by a rogue or broken TEE at the first spend of any note that tx made.
      this.validateWithdrawalMessageHashesInL2ToL1Msgs(creationWithdrawalMessageHashes, creationEffects);

      const creationMetadata = await extractMetadata(creationEffects, this.tokenAddress);
      await this.validateSignerApproval(
        creationMetadata,
        spend.signerApprovalWitness,
        derive(anchorBlockHeader, h => h.state.partial.publicDataTree.root),
      );
      await this.validateSpendAnchorBlockHash(
        creationMetadata.anchorBlockHash,
        anchorBlockHeader,
        spend.anchorBlockHashMembershipWitness,
      );

      const digest = await buildNoteOperationDigest({
        anchorBlockHash: creationMetadata.anchorBlockHash,
        tokenAddress: this.tokenAddress,
        siloedNoteHash,
        requiredNullifiers: creationRequiredNullifiers,
        siloedNoteHashes: creationTeeNotes,
        withdrawalMessageHashes: creationWithdrawalMessageHashes,
      });
      const publicKey = creationMetadata.publicKey();
      if (!verifyK1NoteSignature(spend.signature, digest, publicKey)) {
        throw new Error(`Signature verification failed for note ${siloedNoteHash}`);
      }

      const nullifier = await computeNoteNullifier(uniqueNoteHash, this.tokenAddress, spend.masterNullifierHidingKey);

      if (localNullifierSet.has(nullifier.toBigInt())) {
        throw new Error(`Duplicate spend nullifier ${nullifier} in operation`);
      }
      localNullifierSet.add(nullifier.toBigInt());

      requiredNullifiers.push(nullifier);
      uniqueNoteHashes.push(uniqueNoteHash);
      amountSpent += spend.note.amount.toBigInt();
    }

    return { requiredNullifiers, uniqueNoteHashes, amountSpent };
  }

  /**
   * Assert that none of `nullifiers` are spent at the frozen archive's final state, whose tip is
   * `frozenTipBlockHeader`.
   *
   * TODO(benesjan): The terminology is broken here as generally note is spent and not nullifier.
   */
  private async validateNullifiersUnspentAtFrozenTip(
    nullifiers: Fr[],
    frozenTipBlockHeader: Constrained<BlockHeader>,
    lowNullifierMembershipWitnesses: NullifierMembershipWitness[],
  ): Promise<void> {
    if (lowNullifierMembershipWitnesses.length !== nullifiers.length) {
      throw new Error(
        `Expected ${nullifiers.length} low-nullifier witnesses, got ${lowNullifierMembershipWitnesses.length}`,
      );
    }
    const nullifierRoot = derive(frozenTipBlockHeader, h => h.state.partial.nullifierTree.root);
    for (let i = 0; i < nullifiers.length; i++) {
      await verifyNullifierNonMembership(nullifiers[i]!, lowNullifierMembershipWitnesses[i]!, nullifierRoot);
    }
  }

  private async buildOperationCommitments(operation: TokenOperation): Promise<{
    anchorBlockHash: BlockHash;
    siloedNoteHashes: Fr[];
    withdrawalMessageHashes: Fr[];
    requiredNullifiers: Fr[];
  }> {
    const anchorBlockHeader = publicInput(
      operation.anchorBlockHeader,
      "anchor block header is the operation's root of trust",
    );
    const anchorBlockHash = await anchorBlockHeader.hash();

    const { requiredNullifiers: spendNullifiers, amountSpent } = await this.validateSpends(
      operation.spentNotes,
      anchorBlockHeader,
    );
    const { depositMessageNullifiers, amountDeposited } = await this.validateDeposits(
      operation.deposits,
      anchorBlockHeader,
    );
    const { withdrawalMessageHashes, amountWithdrawn } = this.validateWithdrawals(operation.withdrawals);

    const requiredNullifiers = [...spendNullifiers, ...depositMessageNullifiers];

    const amountCreated = operation.createdNotes.reduce((acc, createdNote) => {
      const amount = createdNote.amount.toBigInt();
      if (amount > TX_AMOUNT_CAP) {
        throw new Error(`Created note amount ${amount} exceeds cap ${TX_AMOUNT_CAP}`);
      }
      return acc + amount;
    }, 0n);
    // Balance invariant: sum(spent) + sum(deposits) == sum(created) + sum(withdrawals).
    if (amountSpent + amountDeposited !== amountCreated + amountWithdrawn) {
      throw new Error(
        `Balance mismatch: spent=${amountSpent} deposited=${amountDeposited} created=${amountCreated} withdrawn=${amountWithdrawn}`,
      );
    }

    const siloedNoteHashes = await Promise.all(
      operation.createdNotes.map(async createdNote => {
        return await computeSiloedNoteHash({ ...createdNote, l2Portal: this.tokenAddress });
      }),
    );

    if (new Set(siloedNoteHashes.map(teeNote => teeNote.toBigInt())).size !== siloedNoteHashes.length) {
      throw new Error(`Duplicate tee notes found in operation`);
    }

    if (
      new Set(requiredNullifiers.map(requiredNullifier => requiredNullifier.toBigInt())).size !==
      requiredNullifiers.length
    ) {
      throw new Error(`Duplicate required nullifiers found in operation`);
    }

    if (
      new Set(withdrawalMessageHashes.map(withdrawalMessageHash => withdrawalMessageHash.toBigInt())).size !==
      withdrawalMessageHashes.length
    ) {
      throw new Error(`Duplicate withdrawal message hashes found in operation`);
    }

    return {
      anchorBlockHash,
      siloedNoteHashes,
      withdrawalMessageHashes,
      requiredNullifiers,
    };
  }

  // Sign a digest. The signature will be verified on L2.
  private signForL2(digest: Fr): K1NoteSignature {
    const ethSig = this.ecdsaSigner.sign(Buffer32.fromBuffer(digest.toBuffer()));
    return k1SignatureToK1NoteSignature(ethSig);
  }

  public async signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput> {
    const { anchorBlockHash, siloedNoteHashes, withdrawalMessageHashes, requiredNullifiers } =
      await this.buildOperationCommitments(operation);

    // Shared by every signature below; each digest differs only in its domain byte and the one commitment it signs.
    const digestInput = {
      anchorBlockHash,
      tokenAddress: this.tokenAddress,
      requiredNullifiers,
      siloedNoteHashes,
      withdrawalMessageHashes,
    };

    // A later TEE call checks these before signing that note's spend or that withdrawal's finalization.
    const signatures = (
      await Promise.all(
        siloedNoteHashes.map(siloedNoteHash => buildNoteOperationDigest({ ...digestInput, siloedNoteHash })),
      )
    ).map(digest => this.signForL2(digest));

    const withdrawalSignatures = (
      await Promise.all(
        withdrawalMessageHashes.map(messageHash => buildWithdrawalOperationDigest({ ...digestInput, messageHash })),
      )
    ).map(digest => this.signForL2(digest));

    return {
      signatures,
      withdrawalSignatures,
      requiredNullifiers,
      teeNotes: siloedNoteHashes,
      withdrawalMessageHashes,
    };
  }

  private validateMessageHashInWithdrawalMessageHashes(messageHash: Fr, withdrawalMessageHashes: Fr[]): void {
    if (!withdrawalMessageHashes.some(withdrawalMessageHash => withdrawalMessageHash.equals(messageHash))) {
      throw new Error(`Message hash ${messageHash} not found in withdrawal message hashes`);
    }
  }

  public async signWithdrawalFinalization(input: WithdrawalFinalizationInput): Promise<WithdrawalFinalizationOutput> {
    const messageHash = computeWithdrawMessageHash(this.portalContext, input.withdrawal);

    const archiveRoot = publicInput(input.archiveRoot, 'archive root is verified on L1 upon withdrawal finalization');
    const { txEffect: creationEffects, txBlockHeader } = await verifyAndDecodeArchivedTxEffects(
      input.hints,
      archiveRoot,
    );

    const creationWithdrawalMessageHashes = await extractWithdrawalMessageHashes(creationEffects, this.tokenAddress);
    this.validateMessageHashInWithdrawalMessageHashes(messageHash, creationWithdrawalMessageHashes);

    const creationRequiredNullifiers = await extractRequiredNullifiers(creationEffects, this.tokenAddress);
    this.validateRequiredNullifiers(creationRequiredNullifiers, creationEffects);

    this.validateWithdrawalMessageHashesInL2ToL1Msgs(creationWithdrawalMessageHashes, creationEffects);

    const creationTeeNotes = await extractTeeNotes(creationEffects, this.tokenAddress);

    const creationMetadata = await extractMetadata(creationEffects, this.tokenAddress);

    await this.validateSignerApproval(
      creationMetadata,
      input.signerApprovalWitness,
      derive(txBlockHeader, h => h.state.partial.publicDataTree.root),
    );

    await verifyArchiveMembership(
      creationMetadata.anchorBlockHash,
      input.anchorBlockHashMembershipWitness,
      archiveRoot,
    );

    // Verify that the creation of the message was signed by the TEE.
    const digest = await buildWithdrawalOperationDigest({
      anchorBlockHash: creationMetadata.anchorBlockHash,
      tokenAddress: this.tokenAddress,
      requiredNullifiers: creationRequiredNullifiers,
      siloedNoteHashes: creationTeeNotes,
      withdrawalMessageHashes: creationWithdrawalMessageHashes,
      messageHash,
    });
    const publicKey = creationMetadata.publicKey();
    if (!verifyK1NoteSignature(input.signature, digest, publicKey)) {
      throw new Error(`Signature verification failed for withdrawal ${messageHash}`);
    }

    // L1 stores this opaque id in `$isWithdrawalSpent` to prevent replay of the same withdrawal.
    const withdrawalId = new Buffer32(
      sha256(Buffer.concat([creationEffects.txHash, messageHash].map(f => f.toBuffer()))),
    );

    const finalDigest = buildWithdrawalFinalDigest({
      archiveRoot: input.archiveRoot,
      withdrawalId,
      messageHash,
    });

    const signature = this.ecdsaSigner.sign(finalDigest);

    return { withdrawalId, messageHash, finalDigest, signature };
  }

  public async signFrozenNotesRefundFinalization(
    input: FrozenNotesRefundFinalizationInput,
  ): Promise<FrozenNotesRefundFinalizationOutput> {
    if (input.l1Recipient.isZero()) {
      throw new Error('Refund l1Recipient is the zero address');
    }

    const frozenArchiveRoot = publicInput(input.frozenArchiveRoot, "frozen archive root is the refund's root of trust");
    const anchorBlockHeader = await assertBlockHeaderIsFrozenArchiveTip(
      frozenArchiveRoot,
      input.anchorBlockHeader,
      input.anchorBlockHashMembershipWitness,
    );
    const { requiredNullifiers, uniqueNoteHashes, amountSpent } = await this.validateSpends(
      input.notes,
      anchorBlockHeader,
    );
    if (requiredNullifiers.length === 0) {
      throw new Error('Frozen-notes refund operation must spend at least one note');
    }
    if (requiredNullifiers.length > MAX_FROZEN_NOTES_PER_REFUND) {
      throw new Error(
        `Frozen-notes refund spends ${requiredNullifiers.length} notes, max ${MAX_FROZEN_NOTES_PER_REFUND}`,
      );
    }

    await this.validateNullifiersUnspentAtFrozenTip(
      requiredNullifiers,
      anchorBlockHeader,
      input.lowNullifierMembershipWitnesses,
    );

    // Verify the auth signature for each note.
    if (input.authSignatures.length !== input.notes.length) {
      throw new Error(
        `Frozen-notes refund expected ${input.notes.length} auth signatures, got ${input.authSignatures.length}`,
      );
    }
    if (input.tpkMs.length !== input.notes.length) {
      throw new Error(`Frozen-notes refund expected ${input.notes.length} tpkMs, got ${input.tpkMs.length}`);
    }
    for (let i = 0; i < input.notes.length; i++) {
      const tpkM = input.tpkMs[i]!;
      const noteSpend = input.notes[i]!;
      await this.validateTpkM(tpkM, noteSpend.ownerAddressPreimage);
      const authMessage = await computeFrozenNotesRefundAuthMessage(
        uniqueNoteHashes[i]!,
        input.l1Recipient,
        input.processorTip,
      );
      if (!(await verifyGrumpkinPoseidonSignature(tpkM, input.authSignatures[i]!, authMessage))) {
        throw new Error(
          `Frozen-notes refund auth signature ${i} does not verify under tpk_m for ${noteSpend.note.owner}`,
        );
      }
    }

    const nullifiers = requiredNullifiers.map(nullifier => nullifier);
    const { publicInputs, finalDigest } = buildFrozenNotesRefundFinalDigest({
      portal: this.portalContext,
      frozenArchiveRoot: input.frozenArchiveRoot,
      amount: amountSpent,
      processorTip: input.processorTip,
      l1Recipient: input.l1Recipient,
      nullifiers,
    });
    const signature = this.ecdsaSigner.sign(finalDigest);

    return { nullifiers, publicInputs, finalDigest, signature };
  }

  /** Validates a frozen deposit and signs a refund. */
  public async signFrozenDepositRefundFinalization(
    input: FrozenDepositRefundFinalizationInput,
  ): Promise<FrozenDepositRefundFinalizationOutput> {
    if (input.l1Recipient.isZero()) {
      throw new Error('Refund l1Recipient is the zero address');
    }
    const portal = this.portalContext;
    const preimage = {
      sharedSecretSalt: input.sharedSecretSalt,
      recipient: input.l2Recipient,
      amount: input.amount,
      messageLeafIndex: new Fr(input.messageMembershipWitness.leafIndex),
    };

    // 1. Recompute the deposit message hash.
    const messageHash = await computeDepositMessageHash(portal, preimage);

    // 2. Anchor the block header to the frozen archive tip and verify the message is in it.
    const frozenArchiveRoot = publicInput(input.frozenArchiveRoot, "frozen archive root is the refund's root of trust");
    const anchorBlockHeader = await assertBlockHeaderIsFrozenArchiveTip(
      frozenArchiveRoot,
      input.anchorBlockHeader,
      input.anchorBlockHashMembershipWitness,
    );
    await verifyL1ToL2MessageMembership(
      messageHash,
      input.messageMembershipWitness,
      derive(anchorBlockHeader, h => h.state.l1ToL2MessageTree.root),
    );

    // 3. Compute the siloed deposit-message nullifier and verify it is unspent at the frozen tip.
    await this.validateMasterNullifierHidingKey(input.l2RecipientNhkM, input.l2RecipientAddressPreimage);
    const siloedNullifier = await computeSiloedDepositMessageNullifier(
      portal.l2Portal,
      messageHash,
      input.l2RecipientNhkM,
    );
    await this.validateNullifiersUnspentAtFrozenTip([siloedNullifier], anchorBlockHeader, [
      input.lowNullifierMembershipWitness,
    ]);

    // 4. Verify the l2 recipient authorized this refund
    await this.validateOwnerPreimage(input.l2Recipient, input.l2RecipientAddressPreimage);
    await this.validateTpkM(input.l2RecipientTpkM, input.l2RecipientAddressPreimage);
    const authMessage = await computeFrozenDepositRefundAuthMessage(messageHash, input.l1Recipient, input.processorTip);
    if (!(await verifyGrumpkinPoseidonSignature(input.l2RecipientTpkM, input.authSignature, authMessage))) {
      throw new Error(`Frozen-message refund auth signature does not verify under tpk_m for ${input.l2Recipient}`);
    }

    // 5. Build public inputs in the layout `OxidePortal.refundFrozenDeposit` rebuilds, digest, sign.
    const { publicInputs, finalDigest } = buildFrozenDepositRefundFinalDigest({
      portal,
      frozenArchiveRoot: input.frozenArchiveRoot,
      amount: input.amount,
      processorTip: input.processorTip,
      l1Recipient: input.l1Recipient,
      siloedNullifier,
    });
    const signature = this.ecdsaSigner.sign(finalDigest);

    return { siloedNullifier, publicInputs, finalDigest, signature };
  }

  /**
   * Validates an unprocessed deposit against the frozen archive and signs a refund. Unconstrained counterpart of
   * `noir-projects/unprocessed_deposit_refund/src/main.nr` — the TEE backs up the standard Noir circuits too, not
   * just L2's private side.
   */
  public async signUnprocessedDepositRefundFinalization(
    input: UnprocessedDepositRefundFinalizationInput,
  ): Promise<UnprocessedDepositRefundFinalizationOutput> {
    if (input.l1Recipient.isZero()) {
      throw new Error('Refund l1Recipient is the zero address');
    }
    const portal = this.portalContext;

    // 1. CONSTRAINING MESSAGE WAS NOT PROCESSED

    // 1.1 Anchor `block_header` to the rightmost leaf of the frozen archive.
    const frozenArchiveRoot = publicInput(input.frozenArchiveRoot, "frozen archive root is the refund's root of trust");
    const anchorBlockHeader = await assertBlockHeaderIsFrozenArchiveTip(
      frozenArchiveRoot,
      input.anchorBlockHeader,
      input.anchorBlockHashMembershipWitness,
    );

    // 1.2 Prove the rollup never absorbed the message. `nextAvailableLeafIndex` is the smallest unused leaf index,
    // so an index at or above it is unprocessed.
    const nextAvailableLeafIndex = BigInt(anchorBlockHeader.state.l1ToL2MessageTree.nextAvailableLeafIndex);
    if (input.messageLeafIndex.toBigInt() < nextAvailableLeafIndex) {
      throw new Error(
        `attempting to claim a processed message via the unprocessed deposit refund: (messageLeafIndex ${input.messageLeafIndex} < nextAvailableLeafIndex ${nextAvailableLeafIndex})`,
      );
    }

    // 2. VERIFYING L2_RECIPIENT SIGNATURE

    // 2.1 Recompute the deposit's L1->L2 message hash under the bound portal context, so the caller cannot swap in
    // a different portal.
    const messageHash = await computeDepositMessageHash(portal, {
      sharedSecretSalt: input.sharedSecretSalt,
      recipient: input.l2Recipient,
      amount: input.amount,
      messageLeafIndex: input.messageLeafIndex,
    });

    // 2.2 Constrain that the provided public keys + partial address correspond to `l2Recipient`.
    await this.validateOwnerPreimage(input.l2Recipient, input.l2RecipientAddressPreimage);

    // 2.3 The auth message commits to `messageHash`, `l1Recipient` and `processorTip`, so the recipient's signature
    // cannot be replayed to another destination nor repackaged with an inflated tip.
    await this.validateTpkM(input.l2RecipientTpkM, input.l2RecipientAddressPreimage);
    const authMessage = await computeUnprocessedDepositRefundAuthMessage(
      messageHash,
      input.l1Recipient,
      input.processorTip,
    );
    if (!(await verifyGrumpkinPoseidonSignature(input.l2RecipientTpkM, input.authSignature, authMessage))) {
      throw new Error(`Unprocessed-message refund auth signature does not verify under tpk_m for ${input.l2Recipient}`);
    }

    // 3. CONSTRUCT TEE SIGNATURE

    // 3.1 Siloing the nullifier rather than using the message hash directly shares the nullifier set with the
    // frozen-deposit path, so the two paths cannot double-spend the same deposit.
    await this.validateMasterNullifierHidingKey(input.l2RecipientNhkM, input.l2RecipientAddressPreimage);
    const siloedNullifier = await computeSiloedDepositMessageNullifier(
      portal.l2Portal,
      messageHash,
      input.l2RecipientNhkM,
    );

    // 3.2 Build public inputs in the layout `OxidePortal.refundUnprocessedDeposit` rebuilds, digest, sign.
    const { publicInputs, finalDigest } = buildUnprocessedDepositRefundFinalDigest({
      portal,
      frozenArchiveRoot: input.frozenArchiveRoot,
      amount: input.amount,
      processorTip: input.processorTip,
      l1Recipient: input.l1Recipient,
      messageHash,
      messageLeafIndex: input.messageLeafIndex,
      siloedNullifier,
    });

    const signature = this.ecdsaSigner.sign(finalDigest);

    return { messageHash, siloedNullifier, publicInputs, finalDigest, signature };
  }
}
