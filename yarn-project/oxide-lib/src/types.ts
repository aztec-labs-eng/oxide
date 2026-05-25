import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { Poseidon2Sponge, SpongeBlob } from '@aztec/blob-lib';
import {
  ARCHIVE_HEIGHT,
  L1_TO_L2_MSG_TREE_HEIGHT,
  MAX_NOTE_HASHES_PER_TX,
  MAX_NULLIFIERS_PER_TX,
} from '@aztec/constants';
import { Buffer32 } from '@aztec/foundation/buffer';
import { Signature } from '@aztec/foundation/eth-signature';
import { type ZodFor, schemas, zodFor } from '@aztec/foundation/schemas';
import type { Tuple } from '@aztec/foundation/serialize';
import { isHex } from '@aztec/foundation/string';
import { MembershipWitness } from '@aztec/foundation/trees';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { type BlockHash, EthAddress } from '@aztec/stdlib/block';
import { CompleteAddress } from '@aztec/stdlib/contract';
import { NullifierMembershipWitness, PublicDataWitness } from '@aztec/stdlib/trees';
import { BlockHeader, TxEffect } from '@aztec/stdlib/tx';

import { z } from 'zod';

// TODO(alvaro): `schemas.Buffer32` upstream is `z.string().transform(Buffer32.fromString)`. `Buffer32.fromString`
// reads `this.SIZE`, so zod calling it unbound as `effect.transform(...)` makes `this` the effect
// descriptor and the length check always blows up with "Expected NaN characters long". Wrap the
// static call in an arrow so the class context is preserved. Drop this and use `schemas.Buffer32`
// once upstream switches to `Buffer32.SIZE` (or a bound reference).
const buffer32Schema = z
  .string()
  .refine(isHex, 'Not a valid hex string')
  .transform(s => Buffer32.fromString(s));

export const BALANCES_STORAGE_SLOT = 3;
export const APPROVED_SIGNERS_STORAGE_SLOT = new Fr(4);

// ---------------------------------------------------------------------------
// Zod schema helpers used to encode the types below for the enclave RPC.
// Composed with `jsonStringify` (operator) and `jsonParseWithSchema` /
// `parseAsync` (enclave) from `@aztec/foundation/json-rpc`.
// ---------------------------------------------------------------------------

const archiveMembershipWitnessSchema = MembershipWitness.schemaFor(ARCHIVE_HEIGHT);

// SpongeBlob has no static .schema in @aztec/blob-lib and no `toJSON`, so jsonStringify emits
// its enumerable fields. Mirror that shape in Zod and reconstruct the class instances on parse.
const poseidon2SpongeSchema = z
  .object({
    cache: z.array(schemas.Fr).length(3),
    state: z.array(schemas.Fr).length(4),
    cacheSize: schemas.Integer,
    squeezeMode: z.boolean(),
  })
  .transform(
    ({ cache, state, cacheSize, squeezeMode }) =>
      new Poseidon2Sponge(cache as Tuple<Fr, 3>, state as Tuple<Fr, 4>, cacheSize, squeezeMode),
  );

const spongeBlobSchema = z
  .object({
    sponge: poseidon2SpongeSchema,
    numAbsorbedFields: schemas.Integer,
  })
  .transform(({ sponge, numAbsorbedFields }) => new SpongeBlob(sponge, numAbsorbedFields));

// CompleteAddress.schema returns ZodType<never, ...> because its `fromString` is async and
// the inferred output type collapses to `never`. Wrap async parse explicitly so the schema
// produces an actual `CompleteAddress` instance under `parseAsync`. Validation against the
// owner is rerun by the signer in `validateOwnerPreimage`.
const completeAddressSchema = z
  .string()
  .transform(s => CompleteAddress.fromString(s)) as unknown as ZodFor<CompleteAddress>;

// ---------------------------------------------------------------------------
// Types + their schemas.
// ---------------------------------------------------------------------------

/**
 * Shared core hints for proving a specific tx effect lives at a given index in a target block.
 * Does NOT have data to authenticate the tx block itself — outer hint types (`AncestorEffectsHints`,
 * `ArchivedTxEffectsHints`) provide that authentication via their own anchor block / archive root.
 */
export interface TxEffectsHints {
  /** Header of the block containing the target tx. */
  txBlockHeader: BlockHeader;
  /**
   * Sponge state absorbed into by the target block. Authenticated by the checker via one of:
   * - squeeze check against previousBlockHeader.spongeBlobHash (when prev is in the same checkpoint)
   * - structural equality with SpongeBlob.init() (when prev is in a different checkpoint)
   */
  previousBlockEndSpongeBlob: SpongeBlob;
  /** Header of the block immediately preceding the target in block order. */
  previousBlockHeader: BlockHeader;
  /** Merkle proof that previousBlockHeader's hash is a leaf in anchorBlockHeader.lastArchive. */
  previousBlockArchiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** All tx effects in the target block's body, in order. */
  blockTxEffects: TxEffect[];
  /** Index of the target tx within the block's body. */
  txIndexInBlock: number;
}

export const TxEffectsHintsSchema = zodFor<TxEffectsHints>()(
  z.object({
    txBlockHeader: BlockHeader.schema,
    previousBlockEndSpongeBlob: spongeBlobSchema,
    previousBlockHeader: BlockHeader.schema,
    previousBlockArchiveMembershipWitness: archiveMembershipWitnessSchema,
    blockTxEffects: z.array(TxEffect.schema),
    txIndexInBlock: schemas.Integer,
  }),
);

/** Hints for proving that a tx's effects are in a block that is an ancestor of a given anchor block.
 *  The anchor block header itself is supplied by the consumer (it's a top-level field on the
 *  enclosing operation / finalization input); the witness here is checked against its archive. */
export interface AncestorEffectsHints {
  /**
   * Merkle proof that the tx block's hash is a leaf in the consumer-supplied anchor block's
   * `lastArchive`. Undefined when the tx block IS the anchor block (equality check replaces
   * archive membership).
   */
  archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined;
  txEffectsHints: TxEffectsHints;
}

export const AncestorEffectsHintsSchema = zodFor<AncestorEffectsHints>()(
  z.object({
    archiveMembershipWitness: archiveMembershipWitnessSchema.optional(),
    txEffectsHints: TxEffectsHintsSchema,
  }),
);

/** Hints for proving that a tx's effects are in a block whose hash is a leaf in some archive root.
 *  The archive root itself is supplied by the consumer (e.g. `ExitFinalizationInput.archiveRoot`);
 *  the witness here is checked against that root. */
export interface ArchivedTxEffectsHints {
  /**
   * Merkle proof that the tx block's hash is a leaf in the consumer-supplied archive root.
   */
  archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;

  txEffectsHints: TxEffectsHints;
}

export const ArchivedTxEffectsHintsSchema = zodFor<ArchivedTxEffectsHints>()(
  z.object({
    archiveMembershipWitness: archiveMembershipWitnessSchema,
    txEffectsHints: TxEffectsHintsSchema,
  }),
);

// TEE-side caps on the bridge primitives we accept per TokenOperation. Not part of the
// signed preimage today (Noir side still verifies the 5-field shape); these bound how
// many deposits / exits a caller may assert off-chain.
export const MAX_EXITS = 1;
export const FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT = 10;

/**
 * Secp256k1 ECDSA signature `(r, s)` split into two big-endian 128-bit halves apiece, matching
 * `k1_verify::Signature` in `asserted_token_contract`. Each half is carried as an `Fr` whose value
 * is bounded to `[0, 2^128)`, so it serialises into one Noir `u128` field per slot.
 */
export interface K1NoteSignature {
  sLo: Fr;
  sHi: Fr;
  rLo: Fr;
  rHi: Fr;
}

export const K1NoteSignatureSchema = zodFor<K1NoteSignature>()(
  z.object({
    sLo: schemas.Fr,
    sHi: schemas.Fr,
    rLo: schemas.Fr,
    rHi: schemas.Fr,
  }),
);

/**
 * Grumpkin-Schnorr-Poseidon2 signature `(s, e)` split into 128-bit halves. Used by the
 * escape-door circuits (and re-verified by the TEE) as a second authorization factor under the
 * asset owner's master tagging public key `tpk_m`. Distinct from the enclave's secp256k1
 * `K1NoteSignature` — the escape door signature is user-minted, not a TEE attestation.
 */
export interface GrumpkinPoseidonSignature {
  sLo: Fr;
  sHi: Fr;
  eLo: Fr;
  eHi: Fr;
}

export const GrumpkinPoseidonSignatureSchema = zodFor<GrumpkinPoseidonSignature>()(
  z.object({
    sLo: schemas.Fr,
    sHi: schemas.Fr,
    eLo: schemas.Fr,
    eHi: schemas.Fr,
  }),
);

export interface NoteData {
  amount: Fr;
  owner: AztecAddress;
  randomness: Fr;
}

export const NoteDataSchema = zodFor<NoteData>()(
  z.object({
    amount: schemas.Fr,
    owner: AztecAddress.schema,
    randomness: schemas.Fr,
  }),
);

export interface SpendValidationData {
  note: NoteData;
  ownerAddressPreimage: CompleteAddress;
  masterNullifierHidingKey: GrumpkinScalar;
  creationEffects: TxEffect;
  hints: AncestorEffectsHints;
  signature: K1NoteSignature;
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /**
   * Public-data inclusion proof that the TEE signer's secp256k1 pubkey is in `approved_signers`
   * (value == 1) at the operation's anchor block. Authenticates the signer against the L1->L2
   * registration message that wrote the entry on L2.
   */
  signerApprovalWitness: PublicDataWitness;
}

export const SpendValidationDataSchema = zodFor<SpendValidationData>()(
  z.object({
    note: NoteDataSchema,
    ownerAddressPreimage: completeAddressSchema,
    masterNullifierHidingKey: GrumpkinScalar.schema,
    creationEffects: TxEffect.schema,
    hints: AncestorEffectsHintsSchema,
    signature: K1NoteSignatureSchema,
    anchorBlockHashMembershipWitness: archiveMembershipWitnessSchema,
    signerApprovalWitness: PublicDataWitness.schema,
  }),
);

/**
 * An L1 -> L2 deposit the TEE is asked to credit into a created note.
 *
 * `recipient`/`amount`/`sharedSecret` are the claim() preimage; the TEE rebuilds the
 * stealth recipient hash + claim content hash from them and proves the resulting
 * message hash was inserted into the inbox via membership in the L1->L2 message tree
 * rooted in the operation's anchor block header.
 */
export interface DepositClaim {
  recipient: AztecAddress;
  amount: bigint;
  sharedSecret: Fr;
  messageLeafIndex: bigint;
  siblingPath: Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>;
}

export const DepositClaimSchema = zodFor<DepositClaim>()(
  z.object({
    recipient: AztecAddress.schema,
    amount: schemas.BigInt,
    sharedSecret: schemas.Fr,
    messageLeafIndex: schemas.BigInt,
    siblingPath: z
      .array(schemas.Fr)
      .length(L1_TO_L2_MSG_TREE_HEIGHT)
      .transform(arr => arr as Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>),
  }),
);

/**
 * An L2 -> L1 exit the TEE attests the operation emitted. The TEE derives the content
 * hash from (l1Recipient, amount) internally; callers only need to pass the preimage.
 */
export interface OutboxExit {
  l1Recipient: EthAddress;
  amount: bigint;
}

export const OutboxExitSchema = zodFor<OutboxExit>()(
  z.object({
    l1Recipient: EthAddress.schema,
    amount: schemas.BigInt,
  }),
);

/**
 * Bridge-protocol-wide constant secret used by the L1 -> L2 deposit / signer-registration
 * messages. Single source of truth in TS; mirrored on L1 as `TEEPortal.CONSTANT_SECRET_HASH`
 * which holds `computeSecretHash(BRIDGE_CONSTANT_SECRET)`. Changing either requires a
 * coordinated update on L1, L2, and here. `check_constants.ts` asserts the hash matches.
 */
export const BRIDGE_CONSTANT_SECRET = Fr.ZERO;
export const BRIDGE_CONSTANT_SECRET_HASH = Fr.fromHexString(
  '0x1f8eff65d91ed781c2e7a28a2ff99b7f7506b7293121b5ffcf3cd339c84d2250',
);

/**
 * Bridge identity bound at signer construction time: every operation this signer
 * attests to is implicitly tied to this bridge, so callers cannot smuggle in a
 * different `l2Bridge`/`l1Portal`/etc. per operation. `l2Bridge` doubles as the
 * token contract address used for note siloing and for the `tokenAddress` slot
 * in the signed preimage.
 */
export interface BridgeContext {
  l1Portal: EthAddress;
  l1ChainId: bigint;
  l2Bridge: AztecAddress;
  rollupVersion: bigint;
}

export const BridgeContextSchema = zodFor<BridgeContext>()(
  z.object({
    l1Portal: EthAddress.schema,
    l1ChainId: schemas.BigInt,
    l2Bridge: AztecAddress.schema,
    rollupVersion: schemas.BigInt,
  }),
);

export interface TokenOperation {
  anchorBlockHeader: BlockHeader;
  spentNotes: SpendValidationData[];
  createdNotes: NoteData[];
  deposits: DepositClaim[];
  exits: OutboxExit[];
}

export const TokenOperationSchema = zodFor<TokenOperation>()(
  z.object({
    anchorBlockHeader: BlockHeader.schema,
    spentNotes: z.array(SpendValidationDataSchema),
    createdNotes: z.array(NoteDataSchema),
    deposits: z.array(DepositClaimSchema),
    exits: z.array(OutboxExitSchema),
  }),
);

/**
 * Output of `signTokenOperation`: one per-note Schnorr signature per created note (in
 * `signatures`), one per-exit Schnorr signature per L2->L1 exit (in `exitSignatures`), and the
 * three field arrays the L2 contract needs in DA capsules / the L1 finalizer needs to re-bind
 * (`requiredNullifiers`, `teeNotes`, `exitMessageHashes`).
 */
export interface SignTokenOperationOutput {
  signatures: K1NoteSignature[];
  exitSignatures: K1NoteSignature[];
  requiredNullifiers: Fr[];
  teeNotes: Fr[];
  exitMessageHashes: Fr[];
}

export const SignTokenOperationOutputSchema = zodFor<SignTokenOperationOutput>()(
  z.object({
    signatures: z.array(K1NoteSignatureSchema),
    exitSignatures: z.array(K1NoteSignatureSchema),
    requiredNullifiers: z.array(schemas.Fr),
    teeNotes: z.array(schemas.Fr),
    exitMessageHashes: z.array(schemas.Fr),
  }),
);

export interface ExitFinalizationInput {
  archiveRoot: Fr;
  creationEffects: TxEffect;
  hints: ArchivedTxEffectsHints;
  signature: K1NoteSignature;
  exit: OutboxExit;
  // Path to check that the tx.anchorBlockHash in metadata is a member of archive root
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /**
   * Public-data inclusion proof that the TEE signer's secp256k1 pubkey is approved at the burn
   * tx's block. Verified against `hints.txBlockHeader.state.partial.publicDataTree.root`, which is
   * already authenticated by `checkAncestorEffectsHintsAtArchiveRoot` (txBlockHeader's hash is
   * proven to be a leaf of `archiveRoot`).
   */
  signerApprovalWitness: PublicDataWitness;
}

export const ExitFinalizationInputSchema = zodFor<ExitFinalizationInput>()(
  z.object({
    archiveRoot: schemas.Fr,
    creationEffects: TxEffect.schema,
    hints: ArchivedTxEffectsHintsSchema,
    signature: K1NoteSignatureSchema,
    exit: OutboxExitSchema,
    anchorBlockHashMembershipWitness: archiveMembershipWitnessSchema,
    signerApprovalWitness: PublicDataWitness.schema,
  }),
);

export interface ExitFinalizationOutput {
  /**
   * Opaque 32-byte nullifier key L1 uses via `$isWithdrawalSpent`. Derived as
   * `sha256(TeeSignedData(EXIT, ...).toFields())` so it is unique per
   * (operation, exitIndex) - the first TEE binding.
   */
  initiationDigest: Buffer32;
  /** L2->L1 message hash for the exit, same value L1 rebuilds from the withdraw params. */
  messageHash: Fr;
  /** 32-byte ECDSA preimage hash `TEEPortal.withdraw` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const ExitFinalizationOutputSchema = zodFor<ExitFinalizationOutput>()(
  z.object({
    initiationDigest: buffer32Schema,
    messageHash: schemas.Fr,
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

/**
 * Common anchor-binding inputs every post-freeze finalization carries. Both escape-door routes
 * pin themselves to the same shape: the freeze archive root, the anchor block whose state roots
 * the witness checks run against, and the membership proof that the anchor block sits in that
 * archive. Kept as a shared shape so the two finalization inputs and their zod schemas can't
 * drift on the common fields.
 */
export interface FrozenAnchorInput {
  /** Pinned freeze archive the proof + signature verify against. */
  archiveRoot: Fr;
  /** Anchor block whose state roots the per-witness checks run against. Must be a descendant of `archiveRoot`. */
  anchorBlockHeader: BlockHeader;
  /** Membership proof that `anchorBlockHeader.hash()` is a leaf of `archiveRoot`. */
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
}

const frozenAnchorInputSchemaShape = {
  archiveRoot: schemas.Fr,
  anchorBlockHeader: BlockHeader.schema,
  anchorBlockHashMembershipWitness: archiveMembershipWitnessSchema,
} as const;

/**
 * Input to `signFrozenNotesEscapeDoorFinalization`. The signer validates `notes` against the
 * `FrozenAnchorInput`'s anchor block the same way it validates a normal spend, then signs the
 * frozen-notes exit value that L1 will release.
 */
export interface FrozenNotesEscapeDoorFinalizationInput extends FrozenAnchorInput {
  /** Notes being escaped, with their per-note ancestry + signer-approval witnesses. */
  notes: SpendValidationData[];
  /** L1 address the portal will pay (prover-chosen). */
  l1Recipient: EthAddress;
  /** Low-nullifier witnesses, ordered by the nullifiers emitted by `notes`. */
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[];
}

export const FrozenNotesEscapeDoorFinalizationInputSchema = zodFor<FrozenNotesEscapeDoorFinalizationInput>()(
  z.object({
    ...frozenAnchorInputSchemaShape,
    notes: z.array(SpendValidationDataSchema),
    l1Recipient: EthAddress.schema,
    lowNullifierMembershipWitnesses: z.array(NullifierMembershipWitness.schema),
  }),
);

export interface FrozenNotesEscapeDoorFinalizationOutput {
  /** Active source nullifiers to pass to `TEEPortal.withdrawFrozenNotes`. */
  nullifiers: Fr[];
  /** Public inputs signed for L1 and passed to the Noir verifier. */
  publicInputs: Fr[];
  /** 32-byte ECDSA preimage hash `TEEPortal.withdrawFrozenNotes` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const FrozenNotesEscapeDoorFinalizationOutputSchema = zodFor<FrozenNotesEscapeDoorFinalizationOutput>()(
  z.object({
    nullifiers: z.array(schemas.Fr),
    publicInputs: z.array(schemas.Fr),
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

/**
 * Input to `signFrozenMessageEscapeDoorFinalization`. One L1->L2 deposit message that is on chain in the
 * inbox but hasn't been consumed by the L2 contract before the portal froze; the TEE attests that
 * the deposit is unclaimed at `archiveRoot` so the L1 portal can refund the locked ERC20.
 *
 * `l1Portal`, `l1ChainId`, `l2Bridge`, `rollupVersion` are read from the signer's bound
 * `bridgeContext` — the caller never supplies them, so the signed digest is implicitly bound to
 * the right (l1Portal, l2Bridge) pair. `l1Portal` appears as a circuit public input so the L1
 * portal can pin it to `address(this)` at withdrawal time.
 */
export interface FrozenMessageEscapeDoorFinalizationInput extends FrozenAnchorInput {
  /** Refund amount; must equal the deposit's locked amount. */
  amount: bigint;
  /** L1 address the portal will refund (prover-chosen, same trust model as the frozen-notes route). */
  l1Recipient: EthAddress;
  /** Original deposit's stealth secret. Combined with `l2Recipient` and the bound bridge context,
   *  must reconstruct the exact `recipientHash` the L1 portal hashed at deposit time. */
  sharedSecret: Fr;
  /** Original deposit's L2 recipient. */
  l2Recipient: AztecAddress;
  /** Sibling path + leaf index proving the deposit's message hash is in
   *  `anchorBlockHeader.state.l1ToL2MessageTree`. The leaf index also feeds the L1->L2 message
   *  hash recomputation, so the witness's `leafIndex` is the single source of truth. */
  messageMembershipWitness: MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  /** Low-leaf witness proving the claim nullifier is NOT in `anchorBlockHeader.state.partial.nullifierTree`. */
  lowNullifierMembershipWitness: NullifierMembershipWitness;
}

export const FrozenMessageEscapeDoorFinalizationInputSchema = zodFor<FrozenMessageEscapeDoorFinalizationInput>()(
  z.object({
    ...frozenAnchorInputSchemaShape,
    amount: schemas.BigInt,
    l1Recipient: EthAddress.schema,
    sharedSecret: schemas.Fr,
    l2Recipient: AztecAddress.schema,
    messageMembershipWitness: MembershipWitness.schemaFor(L1_TO_L2_MSG_TREE_HEIGHT),
    lowNullifierMembershipWitness: NullifierMembershipWitness.schema,
  }),
);

export interface FrozenMessageEscapeDoorFinalizationOutput {
  /** The siloed claim nullifier the L1 portal marks spent and the verifier carries in public inputs. */
  siloedNullifier: Fr;
  /** Public inputs the L1 verifier receives. Order:
   *  [l1ChainId, rollupVersion, l2Bridge, archiveRoot, amount, l1Recipient, siloedNullifier]. */
  publicInputs: Fr[];
  /** 32-byte ECDSA preimage hash `TEEPortal.withdrawFrozenMessage` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const FrozenMessageEscapeDoorFinalizationOutputSchema = zodFor<FrozenMessageEscapeDoorFinalizationOutput>()(
  z.object({
    siloedNullifier: schemas.Fr,
    publicInputs: z.array(schemas.Fr),
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

/**
 * Input to `signUnprocessedMessageEscapeDoorFinalization`. One L1->L2 deposit message that has been
 * posted to the L1 inbox but was never absorbed into a proven L2 block before the portal froze;
 * the TEE attests the deposit is unprocessed at the rightmost block in the frozen archive so the
 * L1 portal can refund.
 *
 * `l1Portal`, `l1ChainId`, `l2Bridge`, `rollupVersion` are read from the signer's bound
 * `bridgeContext` — the caller never supplies them. `l1Portal` and `l1ChainId` ride in the public
 * inputs the L1 verifier checks (`l1Portal` is constrained to `address(this)` when the portal
 * rebuilds the vector), and the recomputed `messageHash` carries `l2Bridge` transitively.
 */
export interface UnprocessedMessageEscapeDoorFinalizationInput {
  /** Pinned freeze archive the proof + signature verify against. */
  frozenArchiveRoot: Fr;
  /** Refund amount; must equal the deposit's locked amount. */
  amount: bigint;
  /** L1 address the portal will refund (prover-chosen, same trust model as the other escape doors). */
  l1Recipient: EthAddress;
  /** Original deposit's stealth secret. */
  messageSecret: Fr;
  /** Original deposit's L2 recipient. */
  l2Recipient: AztecAddress;
  /** `l2Recipient`'s full address preimage. The TEE asserts `compute(publicKeys, partialAddress)
   *  == l2Recipient` and uses `publicKeys.masterTaggingPublicKey` as `tpk_m` for the Schnorr check. */
  l2RecipientAddressPreimage: CompleteAddress;
  /** Inbox leaf index for the deposit message. */
  messageLeafIndex: Fr;
  /** Rightmost block in the frozen archive, whose `next_available_leaf_index` the boundary check reads. */
  blockHeader: BlockHeader;
  blockHeaderArchiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** Grumpkin-Schnorr-Poseidon2 signature under `tpk_m` over
   *  `poseidon2([messageHash, l1Recipient], DOM_SEP__UNPROCESSED_MESSAGE_AUTH)`. Same signature
   *  the matching Noir circuit verifies. */
  authSignature: GrumpkinPoseidonSignature;
}

export const UnprocessedMessageEscapeDoorFinalizationInputSchema =
  zodFor<UnprocessedMessageEscapeDoorFinalizationInput>()(
    z.object({
      frozenArchiveRoot: schemas.Fr,
      amount: schemas.BigInt,
      l1Recipient: EthAddress.schema,
      messageSecret: schemas.Fr,
      l2Recipient: AztecAddress.schema,
      l2RecipientAddressPreimage: completeAddressSchema,
      messageLeafIndex: schemas.Fr,
      blockHeader: BlockHeader.schema,
      blockHeaderArchiveMembershipWitness: archiveMembershipWitnessSchema,
      authSignature: GrumpkinPoseidonSignatureSchema,
    }),
  );

export interface UnprocessedMessageEscapeDoorFinalizationOutput {
  /** Recomputed L1->L2 message hash. The L1 portal also passes this directly to the Noir verifier. */
  messageHash: Fr;
  /** Public inputs the L1 verifier receives. Order: [l1ChainId, rollupVersion, l1Portal,
   *  archiveRoot, amount, l1Recipient, messageHash, messageLeafIndex]. */
  publicInputs: Fr[];
  /** 32-byte ECDSA preimage hash `TEEPortal.withdrawUnprocessedMessage` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const UnprocessedMessageEscapeDoorFinalizationOutputSchema =
  zodFor<UnprocessedMessageEscapeDoorFinalizationOutput>()(
    z.object({
      messageHash: schemas.Fr,
      publicInputs: z.array(schemas.Fr),
      finalDigest: buffer32Schema,
      signature: Signature.schema,
    }),
  );

/**
 * Domain separator for TEE signatures. Prepended to the signed preimage so a
 * signature produced for a note attestation cannot be reused as an exit
 * attestation (or vice versa) even if the remaining fields collide.
 */
export enum TeeSigDomain {
  NOTE = 0,
  EXIT = 1,
}

/**
 * Preimage the TEE signs per (created-note | exit-message) in a TokenOperation.
 *
 * The `signedCommitment` slot carries a siloed note hash for a per-note signature,
 * or an L2->L1 message hash for a per-exit signature. `exitMessageHashes` is the
 * full padded set of exits the operation produces, so every signature (note or exit)
 * binds to the same exit set - a verifier rebuilding the preimage from DA must
 * recover this array too. `domain` separates the two signature types so they
 * cannot be cross-used.
 */
export class TeeSignedData {
  constructor(
    public readonly domain: TeeSigDomain,
    public readonly anchorBlockHash: BlockHash,
    public readonly tokenAddress: AztecAddress,
    public readonly signedCommitment: Fr,
    public readonly requiredNullifiers: Tuple<Fr, typeof MAX_NULLIFIERS_PER_TX>,
    public readonly committedSiloedNoteHashes: Tuple<Fr, typeof MAX_NOTE_HASHES_PER_TX>,
    public readonly exitMessageHashes: Tuple<Fr, typeof MAX_EXITS>,
  ) {}

  toFields(): Fr[] {
    return [
      new Fr(this.domain),
      this.anchorBlockHash.toField(),
      this.tokenAddress.toField(),
      this.signedCommitment,
      ...this.requiredNullifiers,
      ...this.committedSiloedNoteHashes,
      ...this.exitMessageHashes,
    ];
  }
}

/**
 * Uncompressed secp256k1 public key as a pair of 32-byte big-endian coordinates. Each coordinate
 * is wider than a BN254 field, so anything that has to feed the pubkey into a Noir/poseidon
 * digest must split each coordinate into two big-endian `u128` halves first — see
 * `secpPubKeyToFieldHalves` and the `TEEMetadata` mirror on the Noir side.
 */
export interface SecpPublicKey {
  x: Buffer32;
  y: Buffer32;
}

/**
 * Split a 32-byte big-endian secp256k1 coordinate into a pair of `Fr`s each holding the high
 * (bytes 0..16) and low (bytes 16..32) 128 bits. Mirrors the (hi, lo) field-pair layout the
 * L2 contract uses for `TEEMetadata` and for `approved_signers` keying.
 */
export function splitSecpCoord(coord: Buffer32): { hi: Fr; lo: Fr } {
  const buf = coord.toBuffer();
  const hiBuf = Buffer.alloc(32);
  buf.copy(hiBuf, 16, 0, 16);
  const loBuf = Buffer.alloc(32);
  buf.copy(loBuf, 16, 16, 32);
  return { hi: Fr.fromBuffer(hiBuf), lo: Fr.fromBuffer(loBuf) };
}

/**
 * Surface a TEE signer implementation must expose to the rest of the system.
 * Lets consumers (oxide-client operations, bridge fixtures) depend only on this contract so
 * the local in-process signer can be swapped for e.g. a remote TEE attestation service.
 */
export interface TeeSigner {
  readonly publicKey: SecpPublicKey;
  readonly ethAddress: EthAddress;
  /** X25519 encryption pubkey published in the TEE's user_data — bound at registration time. */
  readonly encryptionPublicKey: Buffer32;

  signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput>;
  /** Sign the L1 finalization digest for a withdrawal. Drives both `TEEPortal.withdraw` (when
   *  `archiveRoot` is the rollup's current proven archive) and `TEEPortal.withdrawPendingMessage`
   *  (when `archiveRoot` is the freeze archive) — the digest shape is identical, only the caller
   *  changes which archive root they bind. */
  signExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput>;
  signFrozenNotesEscapeDoorFinalization(
    input: FrozenNotesEscapeDoorFinalizationInput,
  ): Promise<FrozenNotesEscapeDoorFinalizationOutput>;
  signFrozenMessageEscapeDoorFinalization(
    input: FrozenMessageEscapeDoorFinalizationInput,
  ): Promise<FrozenMessageEscapeDoorFinalizationOutput>;
  signUnprocessedMessageEscapeDoorFinalization(
    input: UnprocessedMessageEscapeDoorFinalizationInput,
  ): Promise<UnprocessedMessageEscapeDoorFinalizationOutput>;
}

/**
 * On-wire shape of `da::TEEMetadata` in the L2 token contract: each secp256k1 coordinate of the
 * enclave's signing pubkey is split into a (hi, lo) pair of 128-bit-bounded fields (big-endian
 * halves of the 32-byte coordinate). The capsule carries the 5 fields in this struct's order, and
 * `validation.nr` feeds the (hi, lo) pairs into `k1_verify::safe_verify_signature` as `[u128; 2]`.
 */
export class TEEMetadata {
  constructor(
    public readonly pubKeyXHi: Fr,
    public readonly pubKeyXLo: Fr,
    public readonly pubKeyYHi: Fr,
    public readonly pubKeyYLo: Fr,
    public readonly anchorBlockHash: BlockHash,
  ) {}

  static fromPublicKey(publicKey: SecpPublicKey, anchorBlockHash: BlockHash): TEEMetadata {
    const x = splitSecpCoord(publicKey.x);
    const y = splitSecpCoord(publicKey.y);
    return new TEEMetadata(x.hi, x.lo, y.hi, y.lo, anchorBlockHash);
  }

  /** Reassemble the enclave's k1 pubkey from the four `(hi, lo)` field halves. Inverse of
   *  `fromPublicKey`. */
  publicKey(): SecpPublicKey {
    return {
      x: joinSecpCoord(this.pubKeyXHi, this.pubKeyXLo),
      y: joinSecpCoord(this.pubKeyYHi, this.pubKeyYLo),
    };
  }

  toFields(): Fr[] {
    return [this.pubKeyXHi, this.pubKeyXLo, this.pubKeyYHi, this.pubKeyYLo, this.anchorBlockHash.toField()];
  }
}

function joinSecpCoord(hi: Fr, lo: Fr): Buffer32 {
  const hiBuf = hi.toBuffer().subarray(16, 32);
  const loBuf = lo.toBuffer().subarray(16, 32);
  return Buffer32.fromBuffer(Buffer.concat([hiBuf, loBuf]));
}
