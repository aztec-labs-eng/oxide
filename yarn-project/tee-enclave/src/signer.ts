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

import {
  extractMetadata,
  extractRequiredNullifiers,
  extractTeeNotes,
  extractWithdrawalMessageHashes,
} from '@oxide/oxide-lib/da_extractors.js';
import {
  computeClaimMessageHash,
  computeClaimMessageNullifier,
  computeNoteNullifier,
  computeSignerApprovalLeafSlot,
  computeSiloedNoteHash,
  computeWithdrawMessageHash,
} from '@oxide/oxide-lib/hash.js';
import {
  verifyAnchorBlockIsFrozenArchiveTip,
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

import { checkAncestorEffectsHints, checkAncestorEffectsHintsAtArchiveRoot } from './check_ancestor_effects_hints.js';
import {
  buildFrozenDepositRefundFinalDigest,
  buildFrozenNotesRefundFinalDigest,
  buildNoteOperationDigest,
  buildUnprocessedDepositRefundFinalDigest,
  buildWithdrawalFinalDigest,
  buildWithdrawalOperationDigest,
} from './digest.js';
import { Secp256k1Signer, publicKeyFromPrivateKey, verifyEcdsa } from './libsecp256k1_signer.js';

/**
 * Convert a `(r, s)` ECDSA `Signature` (32-byte big-endian halves) into the field-pair shape
 * the L2 contract reads from a capsule. Each 32-byte scalar splits into a `Fr`-wrapped pair of
 * 128-bit halves (high = bytes 0..16, low = bytes 16..32, big-endian); the corresponding Noir
 * struct deserialises these four fields as `Signature { s_lo, s_hi, r_lo, r_hi }`.
 */
export function k1SignatureToK1NoteSignature(signature: { r: Buffer32; s: Buffer32 }): K1NoteSignature {
  const { hi: rHi, lo: rLo } = splitSecpCoord(signature.r);
  const { hi: sHi, lo: sLo } = splitSecpCoord(signature.s);
  return { rHi, rLo, sHi, sLo };
}

/** Inverse of `k1SignatureToK1NoteSignature`: reassemble the `(r, s)` 32-byte halves from the
 *  field-pair shape (e.g. when reading a published withdrawal signature back from a private log). */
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

/** Verify an ECDSA secp256k1 signature against a 32-byte digest under the given uncompressed
 *  pubkey. The equivalent constrained check happens inside Noir via
 *  `k1_verify::safe_verify_signature`. */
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

  /** Placeholder P-256 encryption pubkey published in `user_data`. The local signer doesn't
   *  actually hold an encryption keypair — fixtures and tests just need a deterministic
   *  non-secret `(X, Y)` to bind. The real enclave supplies a freshly-generated P-256 pubkey
   *  here. */
  get encryptionPublicKey(): P256PublicKey {
    return P256PublicKey.fromCoordinates({ x: Buffer32.ZERO, y: Buffer32.ZERO });
  }

  get tokenAddress(): AztecAddress {
    return this.portalContext.l2Portal;
  }

  static random(portalContext: PortalContext): LocalTeeSigner {
    return new LocalTeeSigner(Buffer32.random(), portalContext);
  }

  /**
   * Returns a new `LocalTeeSigner` with the same key material but a different `PortalContext`.
   * Used when a TEE is shared across multiple portals so the same secp256k1 identity (eth address
   * + pubkey) can be registered on each portal.
   */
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
   * Mirrors validate_anchor_block_hash_in_the_past: the spend's anchor block hash must either
   * equal the operation's anchor block header hash, or be a leaf in that header's archive
   * (i.e. a strictly earlier block).
   */
  private async validateSpendAnchorBlockHash(
    spendAnchorBlockHash: BlockHash,
    operationAnchorBlockHeader: BlockHeader,
    membershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>,
  ): Promise<void> {
    const operationAnchorHash = await operationAnchorBlockHeader.hash();
    if (operationAnchorHash.equals(spendAnchorBlockHash)) {
      return;
    }
    await verifyArchiveMembership({
      blockHash: spendAnchorBlockHash,
      witness: membershipWitness,
      expectedRoot: operationAnchorBlockHeader.lastArchive.root,
      label: `spend anchor block ${spendAnchorBlockHash} in operation archive`,
    });
  }

  /**
   * Verifies the TEE signer that produced `metadata.pubKey{X,Y}` is registered in the token's
   * `approved_signers` map at some authenticated public-data tree state. Callers must supply a
   * `publicDataTreeRoot` that has already been authenticated upstream (e.g. from an authenticated
   * block header). The map only ever writes `true` (gated by an L1->L2 message in
   * `consume_signer_registration`), so an inclusion proof of value == 1 is sufficient.
   */
  private async validateSignerApproval(
    metadata: TEEMetadata,
    witness: PublicDataWitness,
    publicDataTreeRoot: Fr,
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

    await verifyPublicDataMembership({
      witness,
      expectedRoot: publicDataTreeRoot,
      label: 'signer approval',
    });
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

  /**
   * Validates that withdrawal messages are included in the tx effect of the tx corresponding to the current operation.
   */
  private validateWithdrawalMessageHashesInL2ToL1Msgs(withdrawalMessageHashes: Fr[], creationEffects: TxEffect): void {
    for (const withdrawalMessageHash of withdrawalMessageHashes) {
      if (!creationEffects.l2ToL1Msgs.some(msg => msg.equals(withdrawalMessageHash))) {
        throw new Error(
          `Attested withdrawal message hash ${withdrawalMessageHash} not found in creation tx l2ToL1Msgs`,
        );
      }
    }
  }

  /**
   * For each deposit, rebuild the L1->L2 message hash from the claim preimage + portal
   * context, prove the message hash is a leaf in the l1ToL2MessageTree rooted in the
   * operation's anchor block header, and compute the matching claim nullifier. The
   * nullifier is folded into `requiredNullifiers` by `signTokenOperation` so the
   * existing TeeSignedData preimage already binds the signature to which specific
   * deposits the TEE attested (no preimage extension needed for deposits).
   */
  private async validateDeposits(
    deposits: DepositClaim[],
    anchorBlockHeader: BlockHeader,
  ): Promise<{ depositClaimNullifiers: Fr[]; amountDeposited: bigint }> {
    if (deposits.length === 0) {
      return { depositClaimNullifiers: [], amountDeposited: 0n };
    }
    const portal = this.portalContext;
    const l1ToL2Root = anchorBlockHeader.state.l1ToL2MessageTree.root;

    const depositClaimNullifiers: Fr[] = [];
    let amountDeposited = 0n;

    for (const deposit of deposits) {
      const claim = {
        messageSecret: deposit.messageSecret,
        recipient: deposit.recipient,
        amount: deposit.amount,
        messageLeafIndex: new Fr(deposit.messageLeafIndex),
      };
      const messageHash = computeClaimMessageHash(portal, claim);

      const witness = new MembershipWitness(L1_TO_L2_MSG_TREE_HEIGHT, deposit.messageLeafIndex, deposit.siblingPath);
      await verifyL1ToL2MessageMembership({
        messageHash,
        witness,
        expectedRoot: l1ToL2Root,
        label: 'deposit message',
      });

      // Same nullifier the L2 claim() will emit when it consumes this message. Binding
      // it into the signed preimage via `requiredNullifiers` forces the tx to actually
      // consume this exact deposit - swapping in a different claim breaks signature
      // verification on the spend side (because `validateRequiredNullifiers` on the
      // creation tx will not find the swapped-in nullifier).
      const claimNullifier = await computeClaimMessageNullifier(portal.l2Portal, messageHash);
      depositClaimNullifiers.push(claimNullifier);
      amountDeposited += deposit.amount;
    }

    return { depositClaimNullifiers, amountDeposited };
  }

  /** Compute each withdrawal's L2->L1 message hash and enforce the per-withdrawal cap. */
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
    anchorBlockHeader: BlockHeader,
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
      // Validate the owner preimage we got
      await this.validateOwnerPreimage(spend.note.owner, spend.ownerAddressPreimage);
      // Validate that the master nullifier hiding key matches the one in the owner address
      await this.validateMasterNullifierHidingKey(spend.masterNullifierHidingKey, spend.ownerAddressPreimage);

      const siloedNoteHash = await computeSiloedNoteHash({ ...spend.note, l2Portal: this.tokenAddress });

      // Authenticate the note's creation tx and decode its effects from the committed block blob fields.
      const creationEffects = await checkAncestorEffectsHints(spend.hints, anchorBlockHeader);

      const uniqueNoteHash = await this.validateSiloedVsUniqueNoteHash(siloedNoteHash, creationEffects);

      const creationTeeNotes = await extractTeeNotes(creationEffects, this.tokenAddress);
      this.validateSiloedNoteHashInTeeNotes(siloedNoteHash, creationTeeNotes);

      const creationRequiredNullifiers = await extractRequiredNullifiers(creationEffects, this.tokenAddress);
      this.validateRequiredNullifiers(creationRequiredNullifiers, creationEffects);

      const creationWithdrawalMessageHashes = await extractWithdrawalMessageHashes(creationEffects, this.tokenAddress);
      // We do the whole TEE dance because we can't fully trust the outbox - it inherits
      // trust from circuits that may be buggy. So independently verify that every withdrawal
      // the TEE attested in the creation preimage actually shows up as an L2->L1 message
      // in the creation tx's effects. A rogue-or-broken TEE that signed a phantom withdrawal
      // gets caught here, at the first spend of any note produced by that tx.
      this.validateWithdrawalMessageHashesInL2ToL1Msgs(creationWithdrawalMessageHashes, creationEffects);

      const creationMetadata = await extractMetadata(creationEffects, this.tokenAddress);
      await this.validateSignerApproval(
        creationMetadata,
        spend.signerApprovalWitness,
        anchorBlockHeader.state.partial.publicDataTree.root,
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

      // Guard against spending the same note twice within this operation.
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
   * Assert that none of `nullifiers` are spent at the frozen archive's final state.
   */
  private async validateNullifiersUnspentInFrozenArchive(
    nullifiers: Fr[],
    anchorBlockHeader: BlockHeader,
    archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>,
    frozenArchiveRoot: Fr,
    lowNullifierMembershipWitnesses: NullifierMembershipWitness[],
  ): Promise<void> {
    if (lowNullifierMembershipWitnesses.length !== nullifiers.length) {
      throw new Error(
        `Expected ${nullifiers.length} low-nullifier witnesses, got ${lowNullifierMembershipWitnesses.length}`,
      );
    }
    await verifyAnchorBlockIsFrozenArchiveTip({
      anchorBlockHeader,
      archiveMembershipWitness,
      frozenArchiveRoot,
    });
    const nullifierRoot = anchorBlockHeader.state.partial.nullifierTree.root;
    for (let i = 0; i < nullifiers.length; i++) {
      await verifyNullifierNonMembership({
        nullifier: nullifiers[i]!,
        lowLeafWitness: lowNullifierMembershipWitnesses[i]!,
        nullifierRoot,
      });
    }
  }

  private async buildOperationCommitments(operation: TokenOperation): Promise<{
    anchorBlockHash: BlockHash;
    siloedNoteHashes: Fr[];
    withdrawalMessageHashes: Fr[];
    requiredNullifiers: Fr[];
  }> {
    const anchorBlockHeader = operation.anchorBlockHeader;
    const anchorBlockHash = await anchorBlockHeader.hash();

    const { requiredNullifiers: spendNullifiers, amountSpent } = await this.validateSpends(
      operation.spentNotes,
      anchorBlockHeader,
    );
    const { depositClaimNullifiers, amountDeposited } = await this.validateDeposits(
      operation.deposits,
      anchorBlockHeader,
    );
    const { withdrawalMessageHashes, amountWithdrawn } = this.validateWithdrawals(operation.withdrawals);

    // Deposit claim nullifiers fold into `requiredNullifiers`, which every TEE signature commits to.
    const requiredNullifiers = [...spendNullifiers, ...depositClaimNullifiers];

    const amountCreated = operation.createdNotes.reduce((acc, createdNote) => {
      const amount = createdNote.amount.toBigInt();
      // Assert that each note amount doesn't cross per tx limits.
      if (amount > TX_AMOUNT_CAP) {
        throw new Error(`Created note amount ${amount} exceeds cap ${TX_AMOUNT_CAP}`);
      }
      return acc + amount;
    }, 0n);
    // Unified balance invariant: sum(spent) + sum(deposits) == sum(created) + sum(withdrawals).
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

    // This operation produces one TEE signature per created note and one per withdrawal. Every
    // such signature is built over the same operation-level preimage tail — `anchorBlockHash`,
    // `tokenAddress`, `requiredNullifiers`, all `siloedNoteHashes`, all `withdrawalMessageHashes`
    // and differs only in:
    //  (a) which single commitment is being signed (one specific note hash, or one specific
    //      withdrawal message hash) and
    //  (b) a domain byte the digest builder prepends.
    // We hoist the shared tail into `digestInput` so each `build*OperationDigest` call below can
    // splat it in alongside the one varying field.
    const digestInput = {
      anchorBlockHash,
      tokenAddress: this.tokenAddress,
      requiredNullifiers,
      siloedNoteHashes,
      withdrawalMessageHashes,
    };

    // These per-note / per-withdrawal signatures are L2-side attestations: they are what a
    // later TEE call checks before signing for that note's spend or that withdrawal's
    // finalization.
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

    const creationEffects = await checkAncestorEffectsHintsAtArchiveRoot(input.hints, input.archiveRoot);

    const creationWithdrawalMessageHashes = await extractWithdrawalMessageHashes(creationEffects, this.tokenAddress);
    this.validateMessageHashInWithdrawalMessageHashes(messageHash, creationWithdrawalMessageHashes);

    const creationRequiredNullifiers = await extractRequiredNullifiers(creationEffects, this.tokenAddress);
    this.validateRequiredNullifiers(creationRequiredNullifiers, creationEffects);

    this.validateWithdrawalMessageHashesInL2ToL1Msgs(creationWithdrawalMessageHashes, creationEffects);

    const creationTeeNotes = await extractTeeNotes(creationEffects, this.tokenAddress);

    const creationMetadata = await extractMetadata(creationEffects, this.tokenAddress);

    // input.hints.txBlockHeader is already authenticated against archiveRoot by
    // checkAncestorEffectsHintsAtArchiveRoot above, so we can trust its public data tree root.
    await this.validateSignerApproval(
      creationMetadata,
      input.signerApprovalWitness,
      input.hints.txEffectsHints.txBlockHeader.state.partial.publicDataTree.root,
    );

    await verifyArchiveMembership({
      blockHash: creationMetadata.anchorBlockHash,
      witness: input.anchorBlockHashMembershipWitness,
      expectedRoot: input.archiveRoot,
      label: 'operation anchor block',
    });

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
    const { requiredNullifiers, uniqueNoteHashes, amountSpent } = await this.validateSpends(
      input.notes,
      input.anchorBlockHeader,
    );
    if (requiredNullifiers.length === 0) {
      throw new Error('Frozen-notes refund operation must spend at least one note');
    }
    if (requiredNullifiers.length > MAX_FROZEN_NOTES_PER_REFUND) {
      throw new Error(
        `Frozen-notes refund spends ${requiredNullifiers.length} notes, max ${MAX_FROZEN_NOTES_PER_REFUND}`,
      );
    }

    await this.validateNullifiersUnspentInFrozenArchive(
      requiredNullifiers,
      input.anchorBlockHeader,
      input.anchorBlockHashMembershipWitness,
      input.archiveRoot,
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
      archiveRoot: input.archiveRoot,
      amount: amountSpent,
      processorTip: input.processorTip,
      l1Recipient: input.l1Recipient,
      nullifiers,
    });
    const signature = this.ecdsaSigner.sign(finalDigest);

    return { nullifiers, publicInputs, finalDigest, signature };
  }

  /**
   * Sign an frozen-deposit escape: prove and attest that a single L1->L2 deposit message exists
   * in the inbox at `archiveRoot` but has not been consumed on L2 yet. Pair with the matching
   * `frozen_deposit_refund` Noir proof; the L1 portal verifies both at
   * `refundFrozenDeposit` and refunds `amount` to `l1Recipient`.
   *
   * Defense-in-depth: the signer recomputes everything the circuit recomputes — the inbox
   * membership of the message and the non-inclusion of the claim nullifier — and uses its own
   * bound `portalContext.{l1Portal, l1ChainId, l2Portal, rollupVersion}` for those derivations, so
   * a compromised prover cannot trick the TEE into signing over a different portal's deposit.
   */
  public async signFrozenDepositRefundFinalization(
    input: FrozenDepositRefundFinalizationInput,
  ): Promise<FrozenDepositRefundFinalizationOutput> {
    if (input.l1Recipient.isZero()) {
      throw new Error('Refund l1Recipient is the zero address');
    }
    const portal = this.portalContext;
    const claim = {
      messageSecret: input.messageSecret,
      recipient: input.l2Recipient,
      amount: input.amount,
      messageLeafIndex: new Fr(input.messageMembershipWitness.leafIndex),
    };

    // 1. Recompute the deposit's L1->L2 message hash using the bound portal context (never the
    //    caller's claim of l1_portal — that's the implicit l1_portal binding we rely on).
    const messageHash = computeClaimMessageHash(portal, claim);

    // 2. Verify the message is in the anchor block's L1->L2 message tree.
    await verifyL1ToL2MessageMembership({
      messageHash,
      witness: input.messageMembershipWitness,
      expectedRoot: input.anchorBlockHeader.state.l1ToL2MessageTree.root,
      label: 'frozen deposit',
    });

    // 3. Compute the siloed claim nullifier and verify it is unspent in the frozen archive's
    //    final nullifier state. This both pins the anchor block as the frozen-archive tip and
    //    checks non-inclusion against that tip's nullifier tree.
    const siloedNullifier = await computeClaimMessageNullifier(portal.l2Portal, messageHash);
    await this.validateNullifiersUnspentInFrozenArchive(
      [siloedNullifier],
      input.anchorBlockHeader,
      input.anchorBlockHashMembershipWitness,
      input.archiveRoot,
      [input.lowNullifierMembershipWitness],
    );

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
      archiveRoot: input.archiveRoot,
      amount: input.amount,
      processorTip: input.processorTip,
      l1Recipient: input.l1Recipient,
      siloedNullifier,
    });
    const signature = this.ecdsaSigner.sign(finalDigest);

    return { siloedNullifier, publicInputs, finalDigest, signature };
  }

  /**
   * Mirror the checks in `noir-projects/unprocessed_deposit_refund/src/main.nr`, and if they all pass, sign
   * the unprocessed deposit.
   *
   * Note: We re-run the linked circuit's checks because the TEE acts as a backup not only for L2's private side but
   * for standard Noir circuits as well.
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
    await verifyAnchorBlockIsFrozenArchiveTip({
      anchorBlockHeader: input.blockHeader,
      archiveMembershipWitness: input.blockHeaderArchiveMembershipWitness,
      frozenArchiveRoot: input.frozenArchiveRoot,
    });

    // 1.2 Prove the rollup has never absorbed the message and hence that the message is unprocessed.
    //
    // We use ">=" and not ">" as next_available_leaf_index corresponds to the next smallest unused leaf index in
    // the tree of the provided block header.

    const nextAvailableLeafIndex = BigInt(input.blockHeader.state.l1ToL2MessageTree.nextAvailableLeafIndex);
    if (input.messageLeafIndex.toBigInt() < nextAvailableLeafIndex) {
      throw new Error(
        `attempting to claim a processed message via the unprocessed deposit refund: (messageLeafIndex ${input.messageLeafIndex} < nextAvailableLeafIndex ${nextAvailableLeafIndex})`,
      );
    }

    // 2. VERIFYING L2_RECIPIENT SIGNATURE

    // 2.1 Recompute the deposit's L1->L2 message hash using the bound portal context (never the caller's claim of
    // `l1_portal` — that's the implicit l1_portal binding we rely on).
    const messageHash = computeClaimMessageHash(portal, {
      messageSecret: input.messageSecret,
      recipient: input.l2Recipient,
      amount: input.amount,
      messageLeafIndex: input.messageLeafIndex,
    });

    // 2.2 Constrain that the provided public keys + partial address correspond to `l2Recipient`.
    await this.validateOwnerPreimage(input.l2Recipient, input.l2RecipientAddressPreimage);

    // 2.3 Verify the L2 recipient signed the auth message with its own `tsk_m`. The auth message commits to
    // `messageHash`, `l1Recipient`, and `processorTip` so the signature cannot be replayed nor repackaged with an
    // inflated tip.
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

    // 3.1 We could use the message hash directly as the OxidePortal nullifier, but computing the siloed message
    // nullifier and sharing the nullifier set with the frozen-deposit path acts as a secondary check that the two
    // paths cannot double-spend the same deposit.
    const siloedNullifier = await computeClaimMessageNullifier(portal.l2Portal, messageHash);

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
