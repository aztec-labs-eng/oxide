import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { Poseidon2Sponge, SpongeBlob } from '@aztec/blob-lib';
import {
  ARCHIVE_HEIGHT,
  BLOBS_PER_CHECKPOINT,
  L1_TO_L2_MSG_TREE_HEIGHT,
  MAX_L2_TO_L1_MSGS_PER_TX,
  MAX_NOTE_HASHES_PER_TX,
  MAX_NULLIFIERS_PER_TX,
  NULLIFIER_TREE_HEIGHT,
  PUBLIC_DATA_TREE_HEIGHT,
} from '@aztec/constants';
import { Buffer32 } from '@aztec/foundation/buffer';
import { padArrayEnd } from '@aztec/foundation/collection';
import { Point as GrumpkinPoint } from '@aztec/foundation/curves/grumpkin';
import { Signature } from '@aztec/foundation/eth-signature';
import { type ZodFor, schemas, zodFor } from '@aztec/foundation/schemas';
import type { Tuple } from '@aztec/foundation/serialize';
import { isHex } from '@aztec/foundation/string';
import { MembershipWitness, SiblingPath } from '@aztec/foundation/trees';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { type BlockHash, EthAddress } from '@aztec/stdlib/block';
import { CompleteAddress } from '@aztec/stdlib/contract';
import type { PublicKey } from '@aztec/stdlib/keys';
import { CheckpointHeader } from '@aztec/stdlib/rollup';
import {
  NullifierLeafPreimage,
  NullifierMembershipWitness,
  PublicDataTreeLeafPreimage,
  PublicDataWitness,
} from '@aztec/stdlib/trees';
import { BlockHeader } from '@aztec/stdlib/tx';

import { z } from 'zod';

import { P256PublicKey } from './encryption.js';
import {
  DATA_CELLS_PER_BLOB,
  KZG_BYTES_PER_CELL,
  KZG_BYTES_PER_CELL_PROOF,
  KZG_BYTES_PER_COMMITMENT,
} from './kzg_cells.js';
import { MAX_FROZEN_NOTES_PER_REFUND } from './oxide_constants.gen.js';

export { P256PublicKey } from './encryption.js';

// TODO(alvaro): `schemas.Buffer32` upstream is `z.string().transform(Buffer32.fromString)`. `Buffer32.fromString`
// reads `this.SIZE`, so zod calling it unbound as `effect.transform(...)` makes `this` the effect
// descriptor and the length check always blows up with "Expected NaN characters long". Wrap the
// static call in an arrow so the class context is preserved. Drop this and use `schemas.Buffer32`
// once upstream switches to `Buffer32.SIZE` (or a bound reference).
const buffer32Schema = z
  .string()
  .refine(isHex, 'Not a valid hex string')
  .transform(s => Buffer32.fromString(s));

// ---------------------------------------------------------------------------
// Zod schema helpers used to encode the types below for the enclave RPC.
// Composed with `jsonStringify` (operator) and `jsonParseWithSchema` /
// `parseAsync` (enclave) from `@aztec/foundation/json-rpc`.
// ---------------------------------------------------------------------------

// Checks that an array has less than `max` elements or exactly `max` elements if `exact` is provided.
//
// Without this a crafted request with a huge array of invalid entries would otherwise make Zod build one issue per
// element — an amplification vector that could crash the enclave.
function boundedArray<T extends z.ZodTypeAny>(element: T, max: number, field: string, opts?: { exact?: boolean }) {
  return z.preprocess(
    value => {
      if (Array.isArray(value) && value.length > max) {
        throw new Error(`${field} has ${value.length} entries, exceeds max ${max}`);
      }
      return value;
    },
    // eslint-disable-next-line no-restricted-syntax -- the guard above rejects oversized input before this runs.
    opts?.exact ? z.array(element).length(max) : z.array(element),
  );
}

const LEAF_INDEX_BYTES = 32;
const VECTOR_COUNT_BYTES = 4;

function base64CharsFor(bytes: number): number {
  return 4 * Math.ceil(bytes / 3);
}

// Includes "0x"
function hexCharsFor(bytes: number): number {
  return 2 + 2 * bytes;
}

function boundedBytes(expectedBytes: number, maxChars: number, charUnit: string, field: string) {
  return (value: unknown) => {
    if (typeof value === 'string' && value.length > maxChars) {
      throw new Error(`${field} is ${value.length} ${charUnit} chars, exceeds max ${maxChars}`);
    }
    const data = (value as { data?: unknown } | null | undefined)?.data;
    if (Array.isArray(data) && data.length > expectedBytes) {
      throw new Error(`${field} has ${data.length} bytes, exceeds max ${expectedBytes}`);
    }
    return value;
  };
}

function fixedSizeBufferSchema(expectedBytes: number, field: string) {
  return z
    .preprocess(boundedBytes(expectedBytes, base64CharsFor(expectedBytes), 'base64', field), schemas.Buffer)
    .refine(buf => buf.length === expectedBytes, `${field} must be exactly ${expectedBytes} bytes`);
}

const aztecAddressSchema = (field: string): ZodFor<AztecAddress> =>
  z.preprocess(
    boundedBytes(AztecAddress.SIZE_IN_BYTES, hexCharsFor(AztecAddress.SIZE_IN_BYTES), 'hex', field),
    AztecAddress.schema,
  );

const membershipWitnessSchema = <N extends number>(height: N, field: string) =>
  fixedSizeBufferSchema(LEAF_INDEX_BYTES + height * Fr.SIZE_IN_BYTES, field).transform(buf =>
    MembershipWitness.fromBuffer(buf, height),
  );

const siblingPathSchema = <N extends number>(height: N, field: string) =>
  fixedSizeBufferSchema(VECTOR_COUNT_BYTES + height * Fr.SIZE_IN_BYTES, field)
    .refine(
      buf => buf.length >= VECTOR_COUNT_BYTES && buf.readUInt32BE(0) === height,
      `${field} must declare exactly ${height} entries`,
    )
    .transform(buf => SiblingPath.fromBuffer(buf) as SiblingPath<N>);

export const publicDataWitnessSchema = z
  .object({
    index: schemas.BigInt,
    leafPreimage: PublicDataTreeLeafPreimage.schema,
    siblingPath: siblingPathSchema(PUBLIC_DATA_TREE_HEIGHT, 'publicDataWitness.siblingPath'),
  })
  .transform(({ index, leafPreimage, siblingPath }) => new PublicDataWitness(index, leafPreimage, siblingPath));

export const nullifierMembershipWitnessSchema = z
  .object({
    index: schemas.BigInt,
    leafPreimage: NullifierLeafPreimage.schema,
    siblingPath: siblingPathSchema(NULLIFIER_TREE_HEIGHT, 'nullifierMembershipWitness.siblingPath'),
  })
  .transform(
    ({ index, leafPreimage, siblingPath }) => new NullifierMembershipWitness(index, leafPreimage, siblingPath),
  );

export const archiveMembershipWitnessSchema = membershipWitnessSchema(ARCHIVE_HEIGHT, 'archiveMembershipWitness');

// SpongeBlob has no static .schema in @aztec/blob-lib and no `toJSON`, so jsonStringify emits
// its enumerable fields. Mirror that shape in Zod and reconstruct the class instances on parse.
const poseidon2SpongeSchema = z
  .object({
    cache: boundedArray(schemas.Fr, 3, 'sponge.cache', { exact: true }),
    state: boundedArray(schemas.Fr, 4, 'sponge.state', { exact: true }),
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

/** Hints proving a specific tx effect lives at a given index in a target block. */
export interface TxEffectsHints {
  /** Header of the block containing the target tx. */
  txBlockHeader: BlockHeader;
  /**  Sponge state absorbed into by the target block. */
  previousBlockEndSpongeBlob: SpongeBlob;
  /** Header of the block immediately preceding the tx block. */
  previousBlockHeader: BlockHeader;
  /** Merkle proof that previousBlockHeader's hash is a leaf under the verifier-supplied archive root. */
  previousBlockArchiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** The target block's full blob field stream. */
  blockBlobFields: Fr[];
  /** Index of the target tx within the block's body. */
  txIndexInBlock: number;
}

export const TxEffectsHintsSchema = zodFor<TxEffectsHints>()(
  z.object({
    txBlockHeader: BlockHeader.schema,
    previousBlockEndSpongeBlob: spongeBlobSchema,
    previousBlockHeader: BlockHeader.schema,
    previousBlockArchiveMembershipWitness: archiveMembershipWitnessSchema,
    blockBlobFields: boundedArray(schemas.Fr, SpongeBlob.MAX_FIELDS, 'blockBlobFields'),
    txIndexInBlock: schemas.Integer,
  }),
);

/** Relation of the tx block to the anchor block, carrying the proof material that relation requires. */
export type TxBlockAnchorRelation =
  | { kind: 'txBlockIsAnchor' }
  | {
      kind: 'txBlockIsAncestorOfAnchor';
      /** Merkle proof that the tx block's hash is a leaf in the anchor block's `lastArchive`. */
      archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
    };

/** Hints for proving that a tx's effects are in the anchor block or one of its ancestors. */
export interface TxEffectsAtAnchorHints {
  anchorRelation: TxBlockAnchorRelation;
  txEffectsHints: TxEffectsHints;
}

export const TxEffectsAtAnchorHintsSchema = zodFor<TxEffectsAtAnchorHints>()(
  z.object({
    anchorRelation: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('txBlockIsAnchor') }),
      z.object({
        kind: z.literal('txBlockIsAncestorOfAnchor'),
        archiveMembershipWitness: archiveMembershipWitnessSchema,
      }),
    ]),
    txEffectsHints: TxEffectsHintsSchema,
  }),
);

/** Hints for proving that a tx's effects are in a block whose hash is a leaf in some archive root.
 *  The archive root itself is supplied by the consumer (e.g. `WithdrawalFinalizationInput.archiveRoot`);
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

/** Maximum number of prefix cells across a full checkpoint (6 blobs x 64 data cells). */
const MAX_PREFIX_CELLS = BLOBS_PER_CHECKPOINT * DATA_CELLS_PER_BLOB;

/**
 * KZG material authenticating a contiguous prefix of one checkpoint's blob field stream.
 *
 * The `checkpointHeader` is the trust boundary of the KZG path: the verifier must authenticate it before it uses the
 * commitments (see `CheckpointHeaderAuthenticator` in the enclave). Everything else is bound cryptographically:
 * the commitments must hash into `checkpointHeader.blobsHash`, and the cells must pass a batched KZG cell proof
 * verification against the commitments.
 */
export interface KzgCheckpointHints {
  /** Header of the checkpoint that contains the tx block. */
  checkpointHeader: CheckpointHeader;
  /** One 48-byte KZG commitment per blob of the checkpoint, in blob order. */
  blobCommitments: Buffer[];
  /**
   * Contiguous prefix of the checkpoint's blob field stream as EIP-7594 data cells: blob 0 cells 0..63, then blob 1
   * cells 0..63, and so on. The prefix must reach at least to the end of the tx block's field range.
   */
  cells: Buffer[];
  /** One 48-byte KZG cell proof per entry of `cells`. */
  cellProofs: Buffer[];
}

export const KzgCheckpointHintsSchema = zodFor<KzgCheckpointHints>()(
  z.object({
    checkpointHeader: CheckpointHeader.schema,
    blobCommitments: boundedArray(
      fixedSizeBufferSchema(KZG_BYTES_PER_COMMITMENT, 'blobCommitments[]'),
      BLOBS_PER_CHECKPOINT,
      'blobCommitments',
    ),
    cells: boundedArray(fixedSizeBufferSchema(KZG_BYTES_PER_CELL, 'cells[]'), MAX_PREFIX_CELLS, 'cells'),
    cellProofs: boundedArray(
      fixedSizeBufferSchema(KZG_BYTES_PER_CELL_PROOF, 'cellProofs[]'),
      MAX_PREFIX_CELLS,
      'cellProofs',
    ),
  }),
);

/**
 * Hints proving a specific tx effect lives at a given index in a target block, authenticated through KZG cell openings
 * against the checkpoint's blob commitments instead of the Poseidon2 sponge replay of `TxEffectsHints`.
 */
export interface KzgTxEffectsHints {
  /** Header of the block containing the target tx. */
  txBlockHeader: BlockHeader;
  /** KZG material for the checkpoint that contains the tx block. */
  checkpoint: KzgCheckpointHints;
  /** Index of the target tx within the block's body. */
  txIndexInBlock: number;
}

export const KzgTxEffectsHintsSchema = zodFor<KzgTxEffectsHints>()(
  z.object({
    txBlockHeader: BlockHeader.schema,
    checkpoint: KzgCheckpointHintsSchema,
    txIndexInBlock: schemas.Integer,
  }),
);

/** Hints for proving through KZG that a tx's effects are in the anchor block or one of its ancestors. */
export interface KzgTxEffectsAtAnchorHints {
  anchorRelation: TxBlockAnchorRelation;
  txEffectsHints: KzgTxEffectsHints;
}

export const KzgTxEffectsAtAnchorHintsSchema = zodFor<KzgTxEffectsAtAnchorHints>()(
  z.object({
    anchorRelation: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('txBlockIsAnchor') }),
      z.object({
        kind: z.literal('txBlockIsAncestorOfAnchor'),
        archiveMembershipWitness: archiveMembershipWitnessSchema,
      }),
    ]),
    txEffectsHints: KzgTxEffectsHintsSchema,
  }),
);

/**
 * Secp256k1 ECDSA signature `(r, s)` split into two big-endian 128-bit halves apiece, matching
 * `k1_verify::Signature` in `oxide_token_contract`. Each half is carried as an `Fr` whose value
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
    owner: aztecAddressSchema('note.owner'),
    randomness: schemas.Fr,
  }),
);

export interface SpendValidationData {
  note: NoteData;
  ownerAddressPreimage: CompleteAddress;
  masterNullifierHidingKey: GrumpkinScalar;
  hints: TxEffectsAtAnchorHints;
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
    hints: TxEffectsAtAnchorHintsSchema,
    signature: K1NoteSignatureSchema,
    anchorBlockHashMembershipWitness: archiveMembershipWitnessSchema,
    signerApprovalWitness: publicDataWitnessSchema,
  }),
);

export interface SpentDeposit {
  recipient: AztecAddress;
  recipientAddressPreimage: CompleteAddress;
  masterNullifierHidingKey: GrumpkinScalar;
  amount: bigint;
  sharedSecretSalt: Fr;
  messageLeafIndex: bigint;
  siblingPath: Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>;
}

export const SpentDepositSchema = zodFor<SpentDeposit>()(
  z.object({
    recipient: aztecAddressSchema('spentDeposit.recipient'),
    recipientAddressPreimage: completeAddressSchema,
    masterNullifierHidingKey: GrumpkinScalar.schema,
    amount: schemas.BigInt,
    sharedSecretSalt: schemas.Fr,
    messageLeafIndex: schemas.BigInt,
    siblingPath: boundedArray(schemas.Fr, L1_TO_L2_MSG_TREE_HEIGHT, 'siblingPath', { exact: true }).transform(
      arr => arr as Tuple<Fr, typeof L1_TO_L2_MSG_TREE_HEIGHT>,
    ),
  }),
);

/**
 * An L2 -> L1 withdrawal the TEE attests the operation emitted.
 * The content hash is computed from these values.
 */
export interface OutboxWithdrawal {
  l1Recipient: EthAddress;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  randomness: Fr;
}

export const OutboxWithdrawalSchema = zodFor<OutboxWithdrawal>()(
  z.object({
    l1Recipient: EthAddress.schema,
    amount: schemas.BigInt,
    processorTip: schemas.BigInt,
    proverTip: schemas.BigInt,
    randomness: schemas.Fr,
  }),
);

/**
 * Portal identity bound at signer construction time: every operation this signer
 * attests to is implicitly tied to this portal, so callers cannot smuggle in a
 * different `l2Portal`/`l1Portal`/etc. per operation. `l2Portal` doubles as the
 * token contract address used for note siloing and for the `tokenAddress` slot
 * in the signed preimage.
 */
export interface PortalContext {
  l1Portal: EthAddress;
  l1ChainId: bigint;
  l2Portal: AztecAddress;
  rollupVersion: bigint;
}

export const PortalContextSchema = zodFor<PortalContext>()(
  z.object({
    l1Portal: EthAddress.schema,
    l1ChainId: schemas.BigInt,
    l2Portal: aztecAddressSchema('portalContext.l2Portal'),
    rollupVersion: schemas.BigInt,
  }),
);

export interface TokenOperation {
  anchorBlockHeader: BlockHeader;
  spentNotes: SpendValidationData[];
  createdNotes: NoteData[];
  deposits: SpentDeposit[];
  withdrawals: OutboxWithdrawal[];
}

export const TokenOperationSchema = zodFor<TokenOperation>()(
  z.object({
    anchorBlockHeader: BlockHeader.schema,
    spentNotes: boundedArray(SpendValidationDataSchema, MAX_NULLIFIERS_PER_TX, 'spentNotes'),
    createdNotes: boundedArray(NoteDataSchema, MAX_NOTE_HASHES_PER_TX, 'createdNotes'),
    deposits: boundedArray(SpentDepositSchema, MAX_NULLIFIERS_PER_TX, 'deposits'),
    withdrawals: boundedArray(OutboxWithdrawalSchema, MAX_L2_TO_L1_MSGS_PER_TX, 'withdrawals'),
  }),
);

/**
 * Output of `signTokenOperation`: one per-note Schnorr signature per created note (in
 * `signatures`), one per-withdrawal Schnorr signature per L2->L1 withdrawal (in `withdrawalSignatures`), and the
 * three field arrays the L2 contract needs in DA capsules / the L1 finalizer needs to re-bind
 * (`requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`).
 */
export interface SignTokenOperationOutput {
  signatures: K1NoteSignature[];
  withdrawalSignatures: K1NoteSignature[];
  requiredNullifiers: Fr[];
  teeNotes: Fr[];
  withdrawalMessageHashes: Fr[];
}

export const SignTokenOperationOutputSchema = zodFor<SignTokenOperationOutput>()(
  z.object({
    signatures: z.array(K1NoteSignatureSchema),
    withdrawalSignatures: z.array(K1NoteSignatureSchema),
    requiredNullifiers: z.array(schemas.Fr),
    teeNotes: z.array(schemas.Fr),
    withdrawalMessageHashes: z.array(schemas.Fr),
  }),
);

export interface WithdrawalFinalizationInput {
  archiveRoot: Fr;
  hints: ArchivedTxEffectsHints;
  signature: K1NoteSignature;
  withdrawal: OutboxWithdrawal;
  // Path to check that the tx.anchorBlockHash in metadata is a member of archive root
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /**
   * Public-data inclusion proof that the TEE signer's secp256k1 pubkey is approved at the burn
   * tx's block. Verified against `hints.txBlockHeader.state.partial.publicDataTree.root`, which is
   * already authenticated by `verifyAndDecodeArchivedTxEffects` (txBlockHeader's hash is
   * proven to be a leaf of `archiveRoot`).
   */
  signerApprovalWitness: PublicDataWitness;
}

export const WithdrawalFinalizationInputSchema = zodFor<WithdrawalFinalizationInput>()(
  z.object({
    archiveRoot: schemas.Fr,
    hints: ArchivedTxEffectsHintsSchema,
    signature: K1NoteSignatureSchema,
    withdrawal: OutboxWithdrawalSchema,
    anchorBlockHashMembershipWitness: archiveMembershipWitnessSchema,
    signerApprovalWitness: publicDataWitnessSchema,
  }),
);

export interface WithdrawalFinalizationOutput {
  /**
   * Opaque 32-byte withdrawal identifier L1 stores in `$isWithdrawalSpent`. Derived as
   * `sha256(creation_tx_hash || message_hash)`, so it uniquely identifies this withdrawal
   * finalization independently of the outbox leaf used to prove message membership.
   */
  withdrawalId: Buffer32;
  /** L2->L1 message hash for the withdrawal, same value L1 rebuilds from the withdraw params. */
  messageHash: Fr;
  /** 32-byte ECDSA preimage hash `OxidePortal.withdraw` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const WithdrawalFinalizationOutputSchema = zodFor<WithdrawalFinalizationOutput>()(
  z.object({
    withdrawalId: buffer32Schema,
    messageHash: schemas.Fr,
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

export interface FrozenNotesRefundFinalizationInput {
  frozenArchiveRoot: Fr;
  frozenTip: BlockHeader;
  frozenTipMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  notes: SpendValidationData[];
  l1Recipient: EthAddress;
  processorTip: bigint;
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[];
  fbpkMs: PublicKey[];
  authSignatures: GrumpkinPoseidonSignature[];
}

export const FrozenNotesRefundFinalizationInputSchema = zodFor<FrozenNotesRefundFinalizationInput>()(
  z.object({
    frozenArchiveRoot: schemas.Fr,
    frozenTip: BlockHeader.schema,
    frozenTipMembershipWitness: archiveMembershipWitnessSchema,
    notes: boundedArray(SpendValidationDataSchema, MAX_FROZEN_NOTES_PER_REFUND, 'notes'),
    l1Recipient: EthAddress.schema,
    processorTip: schemas.BigInt,
    lowNullifierMembershipWitnesses: boundedArray(
      nullifierMembershipWitnessSchema,
      MAX_FROZEN_NOTES_PER_REFUND,
      'lowNullifierMembershipWitnesses',
    ),
    fbpkMs: boundedArray(GrumpkinPoint.schema, MAX_FROZEN_NOTES_PER_REFUND, 'fbpkMs'),
    authSignatures: boundedArray(GrumpkinPoseidonSignatureSchema, MAX_FROZEN_NOTES_PER_REFUND, 'authSignatures'),
  }),
);

export interface FrozenNotesRefundFinalizationOutput {
  /** Active source nullifiers to pass to `OxidePortal.refundFrozenNotes`. */
  nullifiers: Fr[];
  /** Public inputs signed for L1 and passed to the Noir verifier. */
  publicInputs: Fr[];
  /** 32-byte ECDSA preimage hash `OxidePortal.refundFrozenNotes` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const FrozenNotesRefundFinalizationOutputSchema = zodFor<FrozenNotesRefundFinalizationOutput>()(
  z.object({
    nullifiers: z.array(schemas.Fr),
    publicInputs: z.array(schemas.Fr),
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

export interface FrozenDepositRefundFinalizationInput {
  frozenArchiveRoot: Fr;
  frozenTip: BlockHeader;
  frozenTipMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  sharedSecretSalt: Fr;
  l2Recipient: AztecAddress;
  l2RecipientAddressPreimage: CompleteAddress;
  l2RecipientFbpkM: PublicKey;
  l2RecipientNhkM: GrumpkinScalar;
  messageMembershipWitness: MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  lowNullifierMembershipWitness: NullifierMembershipWitness;
  authSignature: GrumpkinPoseidonSignature;
}

export const FrozenDepositRefundFinalizationInputSchema = zodFor<FrozenDepositRefundFinalizationInput>()(
  z.object({
    frozenArchiveRoot: schemas.Fr,
    frozenTip: BlockHeader.schema,
    frozenTipMembershipWitness: archiveMembershipWitnessSchema,
    amount: schemas.BigInt,
    processorTip: schemas.BigInt,
    l1Recipient: EthAddress.schema,
    sharedSecretSalt: schemas.Fr,
    l2Recipient: aztecAddressSchema('l2Recipient'),
    l2RecipientAddressPreimage: completeAddressSchema,
    l2RecipientFbpkM: GrumpkinPoint.schema,
    l2RecipientNhkM: GrumpkinScalar.schema,
    messageMembershipWitness: membershipWitnessSchema(L1_TO_L2_MSG_TREE_HEIGHT, 'messageMembershipWitness'),
    lowNullifierMembershipWitness: nullifierMembershipWitnessSchema,
    authSignature: GrumpkinPoseidonSignatureSchema,
  }),
);

export interface FrozenDepositRefundFinalizationOutput {
  /** The siloed deposit-message nullifier the L1 portal marks spent and the verifier carries in public inputs. */
  siloedNullifier: Fr;
  /** Public inputs the L1 verifier receives. */
  publicInputs: Fr[];
  /** 32-byte ECDSA preimage hash `OxidePortal.refundFrozenDeposit` recomputes. */
  finalDigest: Buffer32;
  /** ECDSA signature the portal recovers. */
  signature: Signature;
}

export const FrozenDepositRefundFinalizationOutputSchema = zodFor<FrozenDepositRefundFinalizationOutput>()(
  z.object({
    siloedNullifier: schemas.Fr,
    publicInputs: z.array(schemas.Fr),
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

export interface UnprocessedDepositRefundFinalizationInput {
  frozenArchiveRoot: Fr;
  frozenTip: BlockHeader;
  frozenTipMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  amount: bigint;
  processorTip: bigint;
  l1Recipient: EthAddress;
  sharedSecretSalt: Fr;
  l2Recipient: AztecAddress;
  l2RecipientAddressPreimage: CompleteAddress;
  l2RecipientFbpkM: PublicKey;
  l2RecipientNhkM: GrumpkinScalar;
  messageLeafIndex: Fr;
  authSignature: GrumpkinPoseidonSignature;
}

export const UnprocessedDepositRefundFinalizationInputSchema = zodFor<UnprocessedDepositRefundFinalizationInput>()(
  z.object({
    frozenArchiveRoot: schemas.Fr,
    frozenTip: BlockHeader.schema,
    frozenTipMembershipWitness: archiveMembershipWitnessSchema,
    amount: schemas.BigInt,
    processorTip: schemas.BigInt,
    l1Recipient: EthAddress.schema,
    sharedSecretSalt: schemas.Fr,
    l2Recipient: aztecAddressSchema('l2Recipient'),
    l2RecipientAddressPreimage: completeAddressSchema,
    l2RecipientFbpkM: GrumpkinPoint.schema,
    l2RecipientNhkM: GrumpkinScalar.schema,
    messageLeafIndex: schemas.Fr,
    authSignature: GrumpkinPoseidonSignatureSchema,
  }),
);

export interface UnprocessedDepositRefundFinalizationOutput {
  messageHash: Fr;
  siloedNullifier: Fr;
  publicInputs: Fr[];
  finalDigest: Buffer32;
  signature: Signature;
}

export const UnprocessedDepositRefundFinalizationOutputSchema = zodFor<UnprocessedDepositRefundFinalizationOutput>()(
  z.object({
    messageHash: schemas.Fr,
    siloedNullifier: schemas.Fr,
    publicInputs: z.array(schemas.Fr),
    finalDigest: buffer32Schema,
    signature: Signature.schema,
  }),
);

/** Noir `BoundedVec` layout: zero-padded storage, then the element count */
function boundedVecFields(items: Fr[], maxLen: number): Fr[] {
  return [
    ...padArrayEnd(items, Fr.zero(), maxLen, `Set of ${items.length} exceeds max ${maxLen}`),
    new Fr(items.length),
  ];
}

export class TeeSignedData {
  constructor(
    public readonly domain: number,
    public readonly anchorBlockHash: BlockHash,
    public readonly tokenAddress: AztecAddress,
    public readonly signedCommitment: Fr,
    public readonly requiredNullifiers: Fr[],
    public readonly committedSiloedNoteHashes: Fr[],
    public readonly withdrawalMessageHashes: Fr[],
  ) {}

  toFields(): Fr[] {
    return [
      new Fr(this.domain),
      this.anchorBlockHash.toFr(),
      this.tokenAddress.toField(),
      this.signedCommitment,
      ...boundedVecFields(this.requiredNullifiers, MAX_NULLIFIERS_PER_TX),
      ...boundedVecFields(this.committedSiloedNoteHashes, MAX_NOTE_HASHES_PER_TX),
      ...boundedVecFields(this.withdrawalMessageHashes, MAX_L2_TO_L1_MSGS_PER_TX),
    ];
  }
}

export interface SecpPublicKey {
  x: Buffer32;
  y: Buffer32;
}

export function splitSecpCoord(coord: Buffer32): { hi: Fr; lo: Fr } {
  const buf = coord.toBuffer();
  const hiBuf = Buffer.alloc(32);
  buf.copy(hiBuf, 16, 0, 16);
  const loBuf = Buffer.alloc(32);
  buf.copy(loBuf, 16, 16, 32);
  return { hi: Fr.fromBuffer(hiBuf), lo: Fr.fromBuffer(loBuf) };
}
export interface TeeSigner {
  readonly publicKey: SecpPublicKey;
  readonly ethAddress: EthAddress;
  readonly encryptionPublicKey: P256PublicKey;

  signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput>;
  signWithdrawalFinalization(input: WithdrawalFinalizationInput): Promise<WithdrawalFinalizationOutput>;
  signFrozenNotesRefundFinalization(
    input: FrozenNotesRefundFinalizationInput,
  ): Promise<FrozenNotesRefundFinalizationOutput>;
  signFrozenDepositRefundFinalization(
    input: FrozenDepositRefundFinalizationInput,
  ): Promise<FrozenDepositRefundFinalizationOutput>;
  signUnprocessedDepositRefundFinalization(
    input: UnprocessedDepositRefundFinalizationInput,
  ): Promise<UnprocessedDepositRefundFinalizationOutput>;
}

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
    return [this.pubKeyXHi, this.pubKeyXLo, this.pubKeyYHi, this.pubKeyYLo, this.anchorBlockHash.toFr()];
  }
}

function joinSecpCoord(hi: Fr, lo: Fr): Buffer32 {
  const hiBuf = hi.toBuffer().subarray(16, 32);
  const loBuf = lo.toBuffer().subarray(16, 32);
  return Buffer32.fromBuffer(Buffer.concat([hiBuf, loBuf]));
}
