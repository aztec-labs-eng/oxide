import { Fr, GrumpkinScalar, Point } from '@aztec/aztec.js/fields';
import {
  ARCHIVE_HEIGHT,
  DomainSeparator,
  L1_TO_L2_MSG_TREE_HEIGHT,
  MAX_NOTE_HASHES_PER_TX,
  MAX_NULLIFIERS_PER_TX,
} from '@aztec/constants';
import { Buffer32 } from '@aztec/foundation/buffer';
import { padArrayEnd } from '@aztec/foundation/collection';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { Secp256k1Signer } from '@aztec/foundation/crypto/secp256k1-signer';
import { sha256 } from '@aztec/foundation/crypto/sha256';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { type MembershipWitness, computeRootFromSiblingPath } from '@aztec/foundation/trees';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import {
  computeL1ToL2MessageNullifier,
  computeL2ToL1MessageHash,
  computeNoteHashNonce,
  computePublicDataTreeLeafSlot,
  computeUniqueNoteHash,
  deriveStorageSlotInMap,
  siloNoteHash,
  siloNullifier,
} from '@aztec/stdlib/hash';
import { computeAddress, computeAppNullifierHidingKey, derivePublicKeyFromSecretKey } from '@aztec/stdlib/keys';
import { L1Actor, L1ToL2Message, L2Actor } from '@aztec/stdlib/messaging';
import type { NullifierMembershipWitness, PublicDataWitness } from '@aztec/stdlib/trees';
import type { BlockHeader, TxEffect } from '@aztec/stdlib/tx';

import {
  checkAncestorEffectsHints,
  checkAncestorEffectsHintsAtArchiveRoot,
  verifyArchiveMembership,
} from './check_ancestor_effects_hints.js';
import {
  extractExitMessageHashes,
  extractMetadata,
  extractRequiredNullifiers,
  extractTeeNotes,
} from './da_extractors.js';
import { generateGrumpkinKeypair, grumpkinSchnorrSign, grumpkinSchnorrVerify } from './grumpkin_schnorr.js';
import { computeStealthRecipientHash, getClaimContentHash, getWithdrawContentHash } from './oxide/content_hash.js';
import {
  buildFrozenNotesExitFinalDigest,
  buildUnclaimedDepositExitFinalDigest,
  buildWithdrawalFinalDigest,
} from './oxide/digest.js';
import {
  APPROVED_SIGNERS_STORAGE_SLOT,
  BALANCES_STORAGE_SLOT,
  BRIDGE_CONSTANT_SECRET,
  BRIDGE_CONSTANT_SECRET_HASH,
  BridgeContext,
  ExitFinalizationInput,
  ExitFinalizationOutput,
  FROZEN_NOTES_EXIT_NULLIFIER_COUNT,
  FrozenNotesExitFinalizationInput,
  FrozenNotesExitFinalizationOutput,
  GrumpkinPoseidonSignature,
  MAX_EXITS,
  SignTokenOperationOutput,
  type TEEMetadata,
  TeeSigDomain,
  TeeSignedData,
  type TeeSigner,
  TokenOperation,
  UnclaimedDepositExitFinalizationInput,
  UnclaimedDepositExitFinalizationOutput,
} from './types.js';

export class LocalTeeSigner implements TeeSigner {
  constructor(
    private readonly privateKey: GrumpkinScalar,
    public readonly publicKey: Point,
    private readonly ecdsaSigner: Secp256k1Signer,
    private readonly bridgeContext: BridgeContext,
  ) {}

  get ethAddress(): EthAddress {
    return this.ecdsaSigner.address;
  }

  /** Placeholder X25519 pubkey published in `user_data`. The local signer doesn't actually
   *  hold an encryption keypair — fixtures and tests just need a deterministic non-secret
   *  bytes32 to bind. The real enclave supplies a freshly-generated Curve25519 pubkey here. */
  get encryptionPublicKey(): Buffer32 {
    return Buffer32.ZERO;
  }

  get tokenAddress(): AztecAddress {
    return this.bridgeContext.l2Bridge;
  }

  static async random(bridgeContext: BridgeContext): Promise<LocalTeeSigner> {
    const { privateKey, publicKey } = await generateGrumpkinKeypair();
    return new LocalTeeSigner(privateKey, publicKey, Secp256k1Signer.random(), bridgeContext);
  }

  /**
   * Returns a new `LocalTeeSigner` with the same key material but a different `BridgeContext`.
   * Used when a TEE is shared across multiple bridges so the same `(ethAddress, grumpkin pubkey)` can
   * be registered on each bridge's portal.
   */
  withBridgeContext(bridgeContext: BridgeContext): LocalTeeSigner {
    return new LocalTeeSigner(this.privateKey, this.publicKey, this.ecdsaSigner, bridgeContext);
  }

  private async validateOwnerPreimage(owner: AztecAddress, ownerAddressPreimage: CompleteAddress): Promise<void> {
    const derivedOwner = await computeAddress(ownerAddressPreimage.publicKeys, ownerAddressPreimage.partialAddress);
    if (!derivedOwner.equals(owner)) {
      throw new Error(`Owner address preimage does not match note owner: expected ${owner}, rederived ${derivedOwner}`);
    }
  }

  private async validateMasterNullifierSecretKey(
    masterNullifierSecretKey: GrumpkinScalar,
    ownerAddressPreimage: CompleteAddress,
  ): Promise<void> {
    const derivedNpk = await derivePublicKeyFromSecretKey(masterNullifierSecretKey);
    const committedNpk = ownerAddressPreimage.publicKeys.masterNullifierPublicKey;
    if (!derivedNpk.equals(committedNpk)) {
      throw new Error(
        `Master nullifier secret key does not match the npk_m committed to by ${ownerAddressPreimage.publicKeys.masterNullifierPublicKey}`,
      );
    }
  }

  private async validateSignature(
    signature: GrumpkinPoseidonSignature,
    domain: TeeSigDomain,
    tokenAddress: AztecAddress,
    signedCommitment: Fr,
    metadata: TEEMetadata,
    requiredNullifiers: Fr[],
    teeNotes: Fr[],
    exitMessageHashes: Fr[],
  ): Promise<void> {
    const signedData = new TeeSignedData(
      domain,
      metadata.anchorBlockHash,
      tokenAddress,
      signedCommitment,
      padArrayEnd(requiredNullifiers, Fr.zero(), MAX_NULLIFIERS_PER_TX),
      padArrayEnd(teeNotes, Fr.zero(), MAX_NOTE_HASHES_PER_TX),
      padArrayEnd(exitMessageHashes, Fr.zero(), MAX_EXITS),
    );
    const publicKey = new Point(metadata.pubKeyX, metadata.pubKeyY, false);
    const ok = await grumpkinSchnorrVerify(publicKey, signature, signedData.toFields());
    if (!ok) {
      throw new Error(`Signature verification failed for signed commitment ${signedCommitment}`);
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
    const { leafIndex, siblingPath } = membershipWitness;
    const computedRoot = await computeRootFromSiblingPath(
      spendAnchorBlockHash.toBuffer(),
      siblingPath.map(f => f.toBuffer()),
      Number(leafIndex),
    );
    const expectedRoot = operationAnchorBlockHeader.lastArchive.root;
    if (!Fr.fromBuffer(computedRoot).equals(expectedRoot)) {
      throw new Error(`Spend anchor block hash ${spendAnchorBlockHash} is not in the operation anchor block's archive`);
    }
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
    const signerKey = await poseidon2Hash([metadata.pubKeyX, metadata.pubKeyY]);
    const innerStorageSlot = await deriveStorageSlotInMap(APPROVED_SIGNERS_STORAGE_SLOT, signerKey);
    const expectedLeafSlot = await computePublicDataTreeLeafSlot(this.tokenAddress, innerStorageSlot);

    const { leaf } = witness.leafPreimage;
    if (!leaf.slot.equals(expectedLeafSlot)) {
      throw new Error(
        `Signer approval witness slot mismatch: expected ${expectedLeafSlot}, got ${leaf.slot}` +
          ` (signer pubkey ${metadata.pubKeyX}, ${metadata.pubKeyY})`,
      );
    }
    if (!leaf.value.equals(new Fr(1n))) {
      throw new Error(
        `Signer pubkey (${metadata.pubKeyX}, ${metadata.pubKeyY}) is not approved` +
          ` (approved_signers value=${leaf.value})`,
      );
    }

    const leafHash = await poseidon2Hash(witness.leafPreimage.toHashInputs());
    const computedRoot = await computeRootFromSiblingPath(
      leafHash.toBuffer(),
      witness.siblingPath.toFields().map(f => f.toBuffer()),
      Number(witness.index),
    );
    if (!Fr.fromBuffer(computedRoot).equals(publicDataTreeRoot)) {
      throw new Error(`Signer approval witness does not match public data root ${publicDataTreeRoot}`);
    }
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

  private validateExitMessageHashesInL2ToL1Msgs(exitMessageHashes: Fr[], creationEffects: TxEffect): void {
    for (const exitMessageHash of exitMessageHashes) {
      if (!creationEffects.l2ToL1Msgs.some(msg => msg.equals(exitMessageHash))) {
        throw new Error(`Attested exit message hash ${exitMessageHash} not found in creation tx l2ToL1Msgs`);
      }
    }
  }

  /**
   * For each deposit, rebuild the L1->L2 message hash from the claim preimage + bridge
   * context, prove the message hash is a leaf in the l1ToL2MessageTree rooted in the
   * operation's anchor block header, and compute the matching claim nullifier. The
   * nullifier is folded into `requiredNullifiers` by `signTokenOperation` so the
   * existing TeeSignedData preimage already binds the signature to which specific
   * deposits the TEE attested (no preimage extension needed for deposits).
   */
  private async validateDeposits(
    operation: TokenOperation,
  ): Promise<{ depositClaimNullifiers: Fr[]; amountDeposited: bigint }> {
    if (operation.deposits.length === 0) {
      return { depositClaimNullifiers: [], amountDeposited: 0n };
    }
    const bridge = this.bridgeContext;

    const l1ToL2Root = operation.anchorBlockHeader.state.l1ToL2MessageTree.root;

    const depositClaimNullifiers: Fr[] = [];
    let amountDeposited = 0n;

    for (const deposit of operation.deposits) {
      const recipientHash = computeStealthRecipientHash(
        deposit.sharedSecret,
        deposit.recipient,
        bridge.l1Portal,
        bridge.l1ChainId,
      );
      const contentHash = getClaimContentHash(recipientHash, deposit.amount);

      const message = new L1ToL2Message(
        new L1Actor(bridge.l1Portal, Number(bridge.l1ChainId)),
        new L2Actor(bridge.l2Bridge, Number(bridge.rollupVersion)),
        contentHash,
        BRIDGE_CONSTANT_SECRET_HASH,
        new Fr(deposit.messageLeafIndex),
      );
      const messageHash = message.hash();

      if (deposit.siblingPath.length !== L1_TO_L2_MSG_TREE_HEIGHT) {
        throw new Error(`deposit siblingPath length ${deposit.siblingPath.length} != ${L1_TO_L2_MSG_TREE_HEIGHT}`);
      }
      const computedRoot = await computeRootFromSiblingPath(
        messageHash.toBuffer(),
        deposit.siblingPath.map(f => f.toBuffer()),
        Number(deposit.messageLeafIndex),
      );
      if (!Fr.fromBuffer(computedRoot).equals(l1ToL2Root)) {
        throw new Error(`deposit message hash ${messageHash} not in l1ToL2MessageTree rooted at ${l1ToL2Root}`);
      }

      // Same nullifier the L2 claim() will emit when it consumes this message. Binding
      // it into the signed preimage via `requiredNullifiers` forces the tx to actually
      // consume this exact deposit - swapping in a different claim breaks signature
      // verification on the spend side (because `validateRequiredNullifiers` on the
      // creation tx will not find the swapped-in nullifier).
      const claimNullifier = await computeL1ToL2MessageNullifier(bridge.l2Bridge, messageHash, BRIDGE_CONSTANT_SECRET);

      depositClaimNullifiers.push(claimNullifier);
      amountDeposited += deposit.amount;
    }

    return { depositClaimNullifiers, amountDeposited };
  }

  /**
   * For each exit, compute the full L2->L1 message hash that the tx would emit
   * (`l2Sender = bridge.l2Bridge`, `l1Recipient = bridge.l1Portal`, content built from
   * `(exit.l1Recipient, exit.amount)`). The caller asserts these hashes appear in the
   * creation tx's outgoing messages, which is how exits are bound to the signature
   * today - the TeeSignedData preimage does not yet carry an exit slot, so this
   * offchain check is the only thing tying the signed operation to the specific exits.
   */
  private validateExits(operation: TokenOperation): { exitMessageHashes: Fr[]; amountExited: bigint } {
    if (operation.exits.length === 0) {
      return { exitMessageHashes: [], amountExited: 0n };
    }
    if (operation.exits.length > MAX_EXITS) {
      throw new Error(`Too many exits: got ${operation.exits.length}, max ${MAX_EXITS}`);
    }
    const bridge = this.bridgeContext;

    const exitMessageHashes: Fr[] = [];
    let amountExited = 0n;
    for (const exit of operation.exits) {
      const content = getWithdrawContentHash(exit.l1Recipient, exit.amount);
      const messageHash = computeL2ToL1MessageHash({
        l2Sender: bridge.l2Bridge,
        l1Recipient: bridge.l1Portal,
        content,
        rollupVersion: new Fr(bridge.rollupVersion),
        chainId: new Fr(bridge.l1ChainId),
      });
      exitMessageHashes.push(messageHash);
      amountExited += exit.amount;
    }
    return { exitMessageHashes, amountExited };
  }

  private async validateSpends(
    operation: TokenOperation,
    anchorBlockHash: BlockHash,
  ): Promise<{
    requiredNullifiers: Fr[];
    amountSpent: bigint;
  }> {
    const localNullifierSet = new Set<bigint>();
    const requiredNullifiers: Fr[] = [];
    let amountSpent = 0n;

    for (const spend of operation.spentNotes) {
      // Validate the owner preimage we got
      await this.validateOwnerPreimage(spend.note.owner, spend.ownerAddressPreimage);
      // Validate that the master nullifier secret key matches the one in the owner address
      await this.validateMasterNullifierSecretKey(spend.masterNullifierSecretKey, spend.ownerAddressPreimage);

      const innerNoteHash = await poseidon2HashWithSeparator(
        [spend.note.amount, spend.note.owner, BALANCES_STORAGE_SLOT, spend.note.randomness],
        DomainSeparator.NOTE_HASH,
      );
      const siloedNoteHash = await siloNoteHash(this.tokenAddress, innerNoteHash);

      // Check that the effects passed in existed
      await checkAncestorEffectsHints(spend.creationEffects, spend.hints, anchorBlockHash);

      const uniqueNoteHash = await this.validateSiloedVsUniqueNoteHash(siloedNoteHash, spend.creationEffects);

      const creationTeeNotes = extractTeeNotes(spend.creationEffects);
      this.validateSiloedNoteHashInTeeNotes(siloedNoteHash, creationTeeNotes);

      const creationRequiredNullifiers = extractRequiredNullifiers(spend.creationEffects);
      this.validateRequiredNullifiers(creationRequiredNullifiers, spend.creationEffects);

      const creationExitMessageHashes = extractExitMessageHashes(spend.creationEffects);
      // We do the whole TEE dance because we can't fully trust the outbox - it inherits
      // trust from circuits that may be buggy. So independently verify that every exit
      // the TEE attested in the creation preimage actually shows up as an L2->L1 message
      // in the creation tx's effects. A rogue-or-broken TEE that signed a phantom exit
      // gets caught here, at the first spend of any note produced by that tx.
      this.validateExitMessageHashesInL2ToL1Msgs(creationExitMessageHashes, spend.creationEffects);

      const creationMetadata = extractMetadata(spend.creationEffects);
      await this.validateSignerApproval(
        creationMetadata,
        spend.signerApprovalWitness,
        operation.anchorBlockHeader.state.partial.publicDataTree.root,
      );
      await this.validateSpendAnchorBlockHash(
        creationMetadata.anchorBlockHash,
        operation.anchorBlockHeader,
        spend.anchorBlockHashMembershipWitness,
      );

      await this.validateSignature(
        spend.signature,
        TeeSigDomain.NOTE,
        this.tokenAddress,
        siloedNoteHash,
        creationMetadata,
        creationRequiredNullifiers,
        creationTeeNotes,
        creationExitMessageHashes,
      );

      const appNsk = await computeAppNullifierHidingKey(spend.masterNullifierSecretKey, this.tokenAddress);
      const innerNullifier = await poseidon2HashWithSeparator([uniqueNoteHash, appNsk], DomainSeparator.NOTE_NULLIFIER);
      const nullifier = await siloNullifier(this.tokenAddress, innerNullifier);

      // Guard against spending the same note twice within this operation.
      if (localNullifierSet.has(nullifier.toBigInt())) {
        throw new Error(`Duplicate spend nullifier ${nullifier} in operation`);
      }
      localNullifierSet.add(nullifier.toBigInt());

      requiredNullifiers.push(nullifier);
      amountSpent += spend.note.amount.toBigInt();
    }

    return { requiredNullifiers, amountSpent };
  }

  private async validateNullifiersNotInAnchorBlock(
    nullifiers: Fr[],
    nullifierRoot: Fr,
    lowNullifierMembershipWitnesses: NullifierMembershipWitness[],
  ): Promise<void> {
    if (lowNullifierMembershipWitnesses.length !== nullifiers.length) {
      throw new Error(
        `Expected ${nullifiers.length} low-nullifier witnesses, got ${lowNullifierMembershipWitnesses.length}`,
      );
    }

    for (let i = 0; i < nullifiers.length; i++) {
      const nullifier = nullifiers[i]!;
      if (nullifier.isZero()) {
        throw new Error('Cannot prove non-inclusion for zero nullifier');
      }

      const witness = lowNullifierMembershipWitnesses[i]!;

      const lowNullifier = witness.leafPreimage.leaf.nullifier;
      if (!lowNullifier.lt(nullifier)) {
        throw new Error(`Low-nullifier witness ${lowNullifier} is not below nullifier ${nullifier}`);
      }

      const nextNullifier = witness.leafPreimage.nextKey;
      if (witness.leafPreimage.nextIndex !== 0n && !nullifier.lt(nextNullifier)) {
        throw new Error(`Low-nullifier witness for ${nullifier} does not skip over it`);
      }

      const leafHash = await poseidon2Hash(witness.leafPreimage.toHashInputs());
      const computedRoot = await computeRootFromSiblingPath(
        leafHash.toBuffer(),
        witness.siblingPath.toFields().map(field => field.toBuffer()),
        Number(witness.index),
      );
      if (!Fr.fromBuffer(computedRoot).equals(nullifierRoot)) {
        throw new Error(`Low-nullifier witness for ${nullifier} is not in the anchor block nullifier tree`);
      }
    }
  }

  private async buildOperationCommitments(operation: TokenOperation): Promise<{
    anchorBlockHash: BlockHash;
    siloedNoteHashes: Fr[];
    exitMessageHashes: Fr[];
    requiredNullifiers: Fr[];
  }> {
    const anchorBlockHash = await operation.anchorBlockHeader.hash();

    const { requiredNullifiers: spendNullifiers, amountSpent } = await this.validateSpends(operation, anchorBlockHash);
    const { depositClaimNullifiers, amountDeposited } = await this.validateDeposits(operation);
    const { exitMessageHashes, amountExited } = this.validateExits(operation);

    // Deposits bind into the signature via the existing `requiredNullifiers` preimage
    // slot - the claim nullifier is deterministic from the message hash, so including
    // it here ties the signature to the exact deposit the TEE attested.
    const requiredNullifiers = [...spendNullifiers, ...depositClaimNullifiers];

    const amountCreated = operation.createdNotes.reduce((acc, createdNote) => acc + createdNote.amount.toBigInt(), 0n);
    // Unified balance invariant: sum(spent) + sum(deposits) == sum(created) + sum(exits).
    if (amountSpent + amountDeposited !== amountCreated + amountExited) {
      throw new Error(
        `Balance mismatch: spent=${amountSpent} deposited=${amountDeposited} created=${amountCreated} exited=${amountExited}`,
      );
    }

    const siloedNoteHashes = await Promise.all(
      operation.createdNotes.map(async createdNote => {
        const innerNoteHash = await poseidon2HashWithSeparator(
          [createdNote.amount, createdNote.owner, BALANCES_STORAGE_SLOT, createdNote.randomness],
          DomainSeparator.NOTE_HASH,
        );
        return siloNoteHash(this.tokenAddress, innerNoteHash);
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
      new Set(exitMessageHashes.map(exitMessageHash => exitMessageHash.toBigInt())).size !== exitMessageHashes.length
    ) {
      throw new Error(`Duplicate exit message hashes found in operation`);
    }

    return {
      anchorBlockHash,
      siloedNoteHashes,
      exitMessageHashes,
      requiredNullifiers,
    };
  }

  public async signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput> {
    const commitments = await this.buildOperationCommitments(operation);

    // Every TEE attestation for this operation (one per created note, one per exit)
    // shares the same preimage tail (requiredNullifiers, teeNotes, exitMessageHashes),
    // differing in which specific commitment lives in the `signedCommitment` slot
    // and in the `domain` discriminator. Per-exit signatures are what TEEPortal
    // will verify at withdrawal-start time on L1 - together with outbox membership
    // of the message hash, they bind the exit to this exact operation.
    const buildSignedData = (domain: TeeSigDomain, signedCommitment: Fr) =>
      new TeeSignedData(
        domain,
        commitments.anchorBlockHash,
        this.tokenAddress,
        signedCommitment,
        padArrayEnd(commitments.requiredNullifiers, Fr.zero(), MAX_NULLIFIERS_PER_TX),
        padArrayEnd(commitments.siloedNoteHashes, Fr.zero(), MAX_NOTE_HASHES_PER_TX),
        padArrayEnd(commitments.exitMessageHashes, Fr.zero(), MAX_EXITS),
      );

    const signatures = await Promise.all(
      commitments.siloedNoteHashes.map(siloedNoteHash =>
        grumpkinSchnorrSign(
          this.privateKey,
          this.publicKey,
          buildSignedData(TeeSigDomain.NOTE, siloedNoteHash).toFields(),
        ),
      ),
    );

    const exitSignatures = await Promise.all(
      commitments.exitMessageHashes.map(exitMessageHash =>
        grumpkinSchnorrSign(
          this.privateKey,
          this.publicKey,
          buildSignedData(TeeSigDomain.EXIT, exitMessageHash).toFields(),
        ),
      ),
    );

    return {
      signatures,
      exitSignatures,
      requiredNullifiers: commitments.requiredNullifiers,
      teeNotes: commitments.siloedNoteHashes,
      exitMessageHashes: commitments.exitMessageHashes,
    };
  }

  private validateMessageHashInExitMessageHashes(messageHash: Fr, exitMessageHashes: Fr[]): void {
    if (!exitMessageHashes.some(exitMessageHash => exitMessageHash.equals(messageHash))) {
      throw new Error(`Message hash ${messageHash} not found in exit message hashes`);
    }
  }

  public async signExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    const content = getWithdrawContentHash(input.exit.l1Recipient, input.exit.amount);
    const bridge = this.bridgeContext;
    const messageHash = computeL2ToL1MessageHash({
      l2Sender: bridge.l2Bridge,
      l1Recipient: bridge.l1Portal,
      content,
      rollupVersion: new Fr(bridge.rollupVersion),
      chainId: new Fr(bridge.l1ChainId),
    });

    await checkAncestorEffectsHintsAtArchiveRoot(input.creationEffects, input.hints, input.archiveRoot);

    const creationExitMessageHashes = extractExitMessageHashes(input.creationEffects);
    this.validateMessageHashInExitMessageHashes(messageHash, creationExitMessageHashes);

    const creationRequiredNullifiers = extractRequiredNullifiers(input.creationEffects);
    this.validateRequiredNullifiers(creationRequiredNullifiers, input.creationEffects);

    this.validateExitMessageHashesInL2ToL1Msgs(creationExitMessageHashes, input.creationEffects);

    const creationTeeNotes = extractTeeNotes(input.creationEffects);

    const creationMetadata = extractMetadata(input.creationEffects);

    // input.hints.txBlockHeader is already authenticated against archiveRoot by
    // checkAncestorEffectsHintsAtArchiveRoot above, so we can trust its public data tree root.
    await this.validateSignerApproval(
      creationMetadata,
      input.signerApprovalWitness,
      input.hints.txEffectsHints.txBlockHeader.state.partial.publicDataTree.root,
    );

    await verifyArchiveMembership(
      creationMetadata.anchorBlockHash.toBuffer(),
      input.anchorBlockHashMembershipWitness,
      input.archiveRoot,
      'operation anchor block',
    );

    await this.validateSignature(
      input.signature,
      TeeSigDomain.EXIT,
      this.tokenAddress,
      messageHash,
      creationMetadata,
      creationRequiredNullifiers,
      creationTeeNotes,
      creationExitMessageHashes,
    );

    // Check this is correct, this is to prevent replays of the withdrawal.
    const withdrawalDigest = new Buffer32(
      sha256(Buffer.concat([input.creationEffects.txHash, messageHash].map(f => f.toBuffer()))),
    );

    const finalDigest = buildWithdrawalFinalDigest({
      archiveRoot: input.archiveRoot,
      withdrawalDigest,
      messageHash,
    });

    const signature = this.ecdsaSigner.sign(finalDigest);

    return { initiationDigest: withdrawalDigest, messageHash, finalDigest, signature };
  }

  public async signFrozenNotesExitFinalization(
    input: FrozenNotesExitFinalizationInput,
  ): Promise<FrozenNotesExitFinalizationOutput> {
    if (input.operation.createdNotes.length !== 0) {
      throw new Error('Frozen-notes exit operation must not create notes');
    }
    if (input.operation.deposits.length !== 0) {
      throw new Error('Frozen-notes exit operation must not consume deposits');
    }
    if (input.operation.exits.length !== 0) {
      throw new Error('Frozen-notes exit operation must not emit L2->L1 messages');
    }

    const anchorBlockHash = await input.operation.anchorBlockHeader.hash();
    const { requiredNullifiers, amountSpent } = await this.validateSpends(input.operation, anchorBlockHash);
    if (requiredNullifiers.length === 0) {
      throw new Error('Frozen-notes exit operation must spend at least one note');
    }
    if (requiredNullifiers.length > FROZEN_NOTES_EXIT_NULLIFIER_COUNT) {
      throw new Error(
        `Frozen-notes exit spends ${requiredNullifiers.length} notes, max ${FROZEN_NOTES_EXIT_NULLIFIER_COUNT}`,
      );
    }
    if (amountSpent !== input.amount) {
      throw new Error(`Frozen-notes exit amount ${input.amount} does not match spent amount ${amountSpent}`);
    }

    await verifyArchiveMembership(
      anchorBlockHash.toBuffer(),
      input.anchorBlockHashMembershipWitness,
      input.archiveRoot,
      'frozen-notes exit operation anchor block',
    );

    await this.validateNullifiersNotInAnchorBlock(
      requiredNullifiers,
      input.operation.anchorBlockHeader.state.partial.nullifierTree.root,
      input.lowNullifierMembershipWitnesses,
    );

    const nullifiers = requiredNullifiers.map(nullifier => nullifier);
    const paddedNullifiers = nullifiers.concat(
      Array(FROZEN_NOTES_EXIT_NULLIFIER_COUNT - nullifiers.length).fill(Fr.zero()),
    );
    const publicInputs = [
      new Fr(this.bridgeContext.l1ChainId),
      new Fr(this.bridgeContext.rollupVersion),
      this.tokenAddress.toField(),
      input.archiveRoot,
      new Fr(input.amount),
      input.recipient.toField(),
    ].concat(paddedNullifiers);

    const finalDigest = buildFrozenNotesExitFinalDigest({
      publicInputs,
    });

    const signature = this.ecdsaSigner.sign(finalDigest);

    return { nullifiers, publicInputs, finalDigest, signature };
  }

  /**
   * Second-phase L1 attestation for `TEEPortal.withdrawPendingMessage`.
   *
   * The digest shape is intentionally identical to `signExitFinalization`; the
   * difference is that L1 verifies it against the archive captured by
   * `TEEPortal.freeze`, so callers must pass that frozen archive as `archiveRoot`.
   */
  public signFrozenExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput> {
    return this.signExitFinalization(input);
  }

  /**
   * Sign an unclaimed-deposit escape: prove and attest that a single L1->L2 deposit message exists
   * in the inbox at `archiveRoot` but has not been consumed on L2 yet. Pair with the matching
   * `unclaimed_deposit_escape_door` Noir proof; the L1 portal verifies both at
   * `withdrawUnclaimedDeposit` and refunds `amount` to `l1Recipient`.
   *
   * Defense-in-depth: the signer recomputes everything the circuit recomputes — the inbox
   * membership of the message and the non-inclusion of the claim nullifier — and uses its own
   * bound `bridgeContext.{l1Portal, l1ChainId, l2Bridge, rollupVersion}` for those derivations, so
   * a compromised prover cannot trick the TEE into signing over a different portal's deposit.
   */
  public async signUnclaimedDepositExitFinalization(
    input: UnclaimedDepositExitFinalizationInput,
  ): Promise<UnclaimedDepositExitFinalizationOutput> {
    const bridge = this.bridgeContext;

    // 1. Recompute the deposit's L1->L2 message hash using the bound bridge context (never the
    //    caller's claim of l1_portal — that's the implicit l1_portal binding we rely on).
    const recipientHash = computeStealthRecipientHash(
      input.sharedSecret,
      input.l2Recipient,
      bridge.l1Portal,
      bridge.l1ChainId,
    );
    const contentHash = getClaimContentHash(recipientHash, input.amount);
    const message = new L1ToL2Message(
      new L1Actor(bridge.l1Portal, Number(bridge.l1ChainId)),
      new L2Actor(bridge.l2Bridge, Number(bridge.rollupVersion)),
      contentHash,
      BRIDGE_CONSTANT_SECRET_HASH,
      input.messageLeafIndex,
    );
    const messageHash = message.hash();

    // 2. Verify the message is in the anchor block's L1->L2 message tree.
    const l1ToL2Root = input.anchorBlockHeader.state.l1ToL2MessageTree.root;
    if (input.messageMembershipWitness.siblingPath.length !== L1_TO_L2_MSG_TREE_HEIGHT) {
      throw new Error(
        `message siblingPath length ${input.messageMembershipWitness.siblingPath.length} != ${L1_TO_L2_MSG_TREE_HEIGHT}`,
      );
    }
    const computedL1ToL2Root = Fr.fromBuffer(
      await computeRootFromSiblingPath(
        messageHash.toBuffer(),
        input.messageMembershipWitness.siblingPath.map(f => f.toBuffer()),
        Number(input.messageLeafIndex),
      ),
    );
    if (!computedL1ToL2Root.equals(l1ToL2Root)) {
      throw new Error(`deposit message hash ${messageHash} not in l1ToL2MessageTree rooted at ${l1ToL2Root}`);
    }

    // 3. Compute the siloed claim nullifier and verify non-inclusion in the anchor block's nullifier tree.
    const siloedNullifier = await computeL1ToL2MessageNullifier(bridge.l2Bridge, messageHash, BRIDGE_CONSTANT_SECRET);
    await this.validateNullifiersNotInAnchorBlock(
      [siloedNullifier],
      input.anchorBlockHeader.state.partial.nullifierTree.root,
      [input.lowNullifierMembershipWitness],
    );

    // 4. Verify the anchor block is in the pinned freeze archive.
    const anchorBlockHash = await input.anchorBlockHeader.hash();
    await verifyArchiveMembership(
      anchorBlockHash.toBuffer(),
      input.anchorBlockHashMembershipWitness,
      input.archiveRoot,
      'unclaimed deposit anchor block',
    );

    // 5. Build public inputs in the layout `TEEPortal.withdrawUnclaimedDeposit` rebuilds, digest, sign.
    const publicInputs = [
      new Fr(bridge.l1ChainId),
      new Fr(bridge.rollupVersion),
      bridge.l2Bridge.toField(),
      input.archiveRoot,
      new Fr(input.amount),
      input.l1Recipient.toField(),
      siloedNullifier,
    ];
    const finalDigest = buildUnclaimedDepositExitFinalDigest({ publicInputs });
    const signature = this.ecdsaSigner.sign(finalDigest);

    return { siloedNullifier, publicInputs, finalDigest, signature };
  }
}
