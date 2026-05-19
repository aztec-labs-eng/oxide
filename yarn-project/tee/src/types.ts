import { Fr, GrumpkinScalar, type Point } from '@aztec/aztec.js/fields';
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

import type { AttestationData } from '@oxide/tee-attestation/attestation_data.js';
import type { UserData } from '@oxide/tee-attestation/user_data.js';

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

/** Hints for proving that a tx's effects are in a block that is an ancestor of a given anchor block. */
export interface AncestorEffectsHints {
  /** Header of the anchor block (verified against the given anchor block hash to extract the archive root). */
  anchorBlockHeader: BlockHeader;
  /**
   * Merkle proof that the tx block's hash is a leaf in anchorBlockHeader.lastArchive.
   * Undefined when the tx block IS the anchor block (equality check replaces archive membership).
   */
  archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined;
  txEffectsHints: TxEffectsHints;
}

export const AncestorEffectsHintsSchema = zodFor<AncestorEffectsHints>()(
  z.object({
    anchorBlockHeader: BlockHeader.schema,
    archiveMembershipWitness: archiveMembershipWitnessSchema.optional(),
    txEffectsHints: TxEffectsHintsSchema,
  }),
);

/** Hints for proving that a tx's effects are in a block whose hash is a leaf in the given archive root. */
export interface ArchivedTxEffectsHints {
  archiveRoot: Fr;
  /**
   * Merkle proof that the tx block's hash is a leaf in archiveRoot.
   */
  archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;

  txEffectsHints: TxEffectsHints;
}

export const ArchivedTxEffectsHintsSchema = zodFor<ArchivedTxEffectsHints>()(
  z.object({
    archiveRoot: Fr.schema,
    archiveMembershipWitness: archiveMembershipWitnessSchema,
    txEffectsHints: TxEffectsHintsSchema,
  }),
);

// TEE-side caps on the bridge primitives we accept per TokenOperation. Not part of the
// signed preimage today (Noir side still verifies the 5-field shape); these bound how
// many deposits / exits a caller may assert off-chain.
export const MAX_EXITS = 1;
export const FROZEN_NOTES_EXIT_NULLIFIER_COUNT = 10;

/** Grumpkin Schnorr signature (s, e) split into 128-bit halves to fit BN254 Fields. */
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
  masterNullifierSecretKey: GrumpkinScalar;
  creationEffects: TxEffect;
  hints: AncestorEffectsHints;
  signature: GrumpkinPoseidonSignature;
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /**
   * Public-data inclusion proof that the TEE signer's grumpkin pubkey is in `approved_signers`
   * (value == 1) at the operation's anchor block. Authenticates the signer against the L1->L2
   * registration message that wrote the entry on L2.
   */
  signerApprovalWitness: PublicDataWitness;
}

export const SpendValidationDataSchema = zodFor<SpendValidationData>()(
  z.object({
    note: NoteDataSchema,
    ownerAddressPreimage: completeAddressSchema,
    masterNullifierSecretKey: GrumpkinScalar.schema,
    creationEffects: TxEffect.schema,
    hints: AncestorEffectsHintsSchema,
    signature: GrumpkinPoseidonSignatureSchema,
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

export const userDataSchema = zodFor<UserData>()(
  z.object({
    publicKeyX: schemas.Fr,
    publicKeyY: schemas.Fr,
    ethAddress: EthAddress.schema,
    encryptionPublicKey: buffer32Schema,
  }),
);

export const AttestationDataSchema = zodFor<AttestationData>()(
  z.object({
    attestation: schemas.Buffer,
    userData: userDataSchema,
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
 * Output of `signTokenOperation`. Named so `signExitFinalization` can accept it
 * directly as `initiation` without the caller having to spread the fields.
 */
export interface SignTokenOperationOutput {
  signatures: GrumpkinPoseidonSignature[];
  exitSignatures: GrumpkinPoseidonSignature[];
  requiredNullifiers: Fr[];
  teeNotes: Fr[];
  exitMessageHashes: Fr[];
}

export const SignTokenOperationOutputSchema = zodFor<SignTokenOperationOutput>()(
  z.object({
    signatures: z.array(GrumpkinPoseidonSignatureSchema),
    exitSignatures: z.array(GrumpkinPoseidonSignatureSchema),
    requiredNullifiers: z.array(schemas.Fr),
    teeNotes: z.array(schemas.Fr),
    exitMessageHashes: z.array(schemas.Fr),
  }),
);

export interface ExitFinalizationInput {
  archiveRoot: Fr;
  creationEffects: TxEffect;
  hints: ArchivedTxEffectsHints;
  signature: GrumpkinPoseidonSignature;
  exit: OutboxExit;
  // Path to check that the tx.anchorBlockHash in metadata is a member of archive root
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /**
   * Public-data inclusion proof that the TEE signer's grumpkin pubkey is approved at the burn tx's
   * block. Verified against `hints.txBlockHeader.state.partial.publicDataTree.root`, which is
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
    signature: GrumpkinPoseidonSignatureSchema,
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
 * Input to `signFrozenNotesExitFinalization`.
 *
 * `operation` must contain the notes being exited as `spentNotes`, and must not
 * contain created notes, deposits, or L2->L1 exits. The signer validates those
 * spent notes the same way it validates a normal spend, then signs the frozen-notes
 * exit value that L1 will release.
 */
export interface FrozenNotesExitFinalizationInput {
  operation: TokenOperation;
  archiveRoot: Fr;
  amount: bigint;
  recipient: EthAddress;
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** Low-nullifier witnesses, ordered by the spend nullifiers emitted by `operation.spentNotes`. */
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[];
}

export const FrozenNotesExitFinalizationInputSchema = zodFor<FrozenNotesExitFinalizationInput>()(
  z.object({
    operation: TokenOperationSchema,
    archiveRoot: schemas.Fr,
    amount: schemas.BigInt,
    recipient: EthAddress.schema,
    anchorBlockHashMembershipWitness: archiveMembershipWitnessSchema,
    lowNullifierMembershipWitnesses: z.array(NullifierMembershipWitness.schema),
  }),
);

export interface FrozenNotesExitFinalizationOutput {
  /** Active source nullifiers to pass to `TEEPortal.withdrawFrozenNotes`. */
  nullifiers: Fr[];
  /** Public inputs signed for L1 and passed to the Noir verifier. */
  publicInputs: Fr[];
  /** 32-byte ECDSA preimage hash `TEEPortal.withdrawFrozenNotes` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const FrozenNotesExitFinalizationOutputSchema = zodFor<FrozenNotesExitFinalizationOutput>()(
  z.object({
    nullifiers: z.array(schemas.Fr),
    publicInputs: z.array(schemas.Fr),
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

/**
 * Input to `signUnclaimedDepositExitFinalization`. One L1->L2 deposit message that is on chain in the
 * inbox but hasn't been consumed by the L2 contract before the portal froze; the TEE attests that
 * the deposit is unclaimed at `archiveRoot` so the L1 portal can refund the locked ERC20.
 *
 * `l1Portal`, `l1ChainId`, `l2Bridge`, `rollupVersion` are read from the signer's bound
 * `bridgeContext` — the caller never supplies them, so the signed digest is implicitly bound to
 * the right (l1Portal, l2Bridge) pair without making `l1Portal` a circuit public input.
 */
export interface UnclaimedDepositExitFinalizationInput {
  /** Pinned freeze archive the proof + signature verify against. */
  archiveRoot: Fr;
  /** Refund amount; must equal the deposit's locked amount. */
  amount: bigint;
  /** L1 address the portal will refund (prover-chosen, same trust model as the frozen-notes route). */
  l1Recipient: EthAddress;
  /** Original deposit's stealth secret. Combined with `l2Recipient` and the bound bridge context,
   *  must reconstruct the exact `recipientHash` the L1 portal hashed at deposit time. */
  sharedSecret: Fr;
  /** Original deposit's L2 recipient. */
  l2Recipient: AztecAddress;
  /** Inbox leaf index for the deposit message. */
  messageLeafIndex: Fr;
  /** Anchor block whose roots the proof verifies against. Must be a descendant of `archiveRoot`. */
  anchorBlockHeader: BlockHeader;
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** Sibling path proving the deposit's message hash is in `anchorBlockHeader.state.l1ToL2MessageTree`. */
  messageMembershipWitness: MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  /** Low-leaf witness proving the claim nullifier is NOT in `anchorBlockHeader.state.partial.nullifierTree`. */
  lowNullifierMembershipWitness: NullifierMembershipWitness;
}

export const UnclaimedDepositExitFinalizationInputSchema = zodFor<UnclaimedDepositExitFinalizationInput>()(
  z.object({
    archiveRoot: schemas.Fr,
    amount: schemas.BigInt,
    l1Recipient: EthAddress.schema,
    sharedSecret: schemas.Fr,
    l2Recipient: AztecAddress.schema,
    messageLeafIndex: schemas.Fr,
    anchorBlockHeader: BlockHeader.schema,
    anchorBlockHashMembershipWitness: archiveMembershipWitnessSchema,
    messageMembershipWitness: MembershipWitness.schemaFor(L1_TO_L2_MSG_TREE_HEIGHT),
    lowNullifierMembershipWitness: NullifierMembershipWitness.schema,
  }),
);

export interface UnclaimedDepositExitFinalizationOutput {
  /** The siloed claim nullifier the L1 portal marks spent and the verifier carries in public inputs. */
  siloedNullifier: Fr;
  /** Public inputs the L1 verifier receives. Order:
   *  [l1ChainId, rollupVersion, l2Bridge, archiveRoot, amount, l1Recipient, siloedNullifier]. */
  publicInputs: Fr[];
  /** 32-byte ECDSA preimage hash `TEEPortal.withdrawUnclaimedDeposit` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const UnclaimedDepositExitFinalizationOutputSchema = zodFor<UnclaimedDepositExitFinalizationOutput>()(
  z.object({
    siloedNullifier: schemas.Fr,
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
 * Surface a TEE signer implementation must expose to the rest of the system.
 * Lets consumers (oxide-client operations, bridge fixtures) depend only on this contract so
 * the local in-process signer can be swapped for e.g. a remote TEE attestation service.
 */
export interface TeeSigner {
  readonly publicKey: Point;
  readonly ethAddress: EthAddress;
  /** X25519 encryption pubkey published in the TEE's user_data — bound at registration time. */
  readonly encryptionPublicKey: Buffer32;

  signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput>;
  signExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput>;
  signFrozenExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput>;
  signFrozenNotesExitFinalization(input: FrozenNotesExitFinalizationInput): Promise<FrozenNotesExitFinalizationOutput>;
  signUnclaimedDepositExitFinalization(
    input: UnclaimedDepositExitFinalizationInput,
  ): Promise<UnclaimedDepositExitFinalizationOutput>;
}

export class TEEMetadata {
  constructor(
    public readonly pubKeyX: Fr,
    public readonly pubKeyY: Fr,
    public readonly anchorBlockHash: BlockHash,
  ) {}

  toFields(): Fr[] {
    return [this.pubKeyX, this.pubKeyY, this.anchorBlockHash.toField()];
  }
}
