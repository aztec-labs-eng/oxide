import { Fr, GrumpkinScalar, type Point } from '@aztec/aztec.js/fields';
import type { SpongeBlob } from '@aztec/blob-lib';
import type { ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import type { Tuple } from '@aztec/foundation/serialize';
import type { MembershipWitness } from '@aztec/foundation/trees';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { BlockHash, EthAddress } from '@aztec/stdlib/block';
import { CompleteAddress } from '@aztec/stdlib/contract';
import type { NullifierMembershipWitness } from '@aztec/stdlib/trees';
import type { BlockHeader, TxEffect } from '@aztec/stdlib/tx';

/** Hints for proving that a tx's effects are in a block that is an ancestor of a given anchor block. */
export interface AncestorEffectsHints {
  /** Header of the anchor block (verified against the given anchor block hash to extract the archive root). */
  anchorBlockHeader: BlockHeader;
  /**
   * Merkle proof that the tx block's hash is a leaf in anchorBlockHeader.lastArchive.
   * Undefined when the tx block IS the anchor block (equality check replaces archive membership).
   */
  archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT> | undefined;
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

export const MAX_EFFECTS = 10;
// TEE-side caps on the bridge primitives we accept per TokenOperation. Not part of the
// signed preimage today (Noir side still verifies the 5-field shape); these bound how
// many deposits / exits a caller may assert off-chain.
export const MAX_DEPOSITS = 1;
export const MAX_EXITS = 1;

/** Grumpkin Schnorr signature (s, e) split into 128-bit halves to fit BN254 Fields. */
export interface GrumpkinPoseidonSignature {
  sLo: Fr;
  sHi: Fr;
  eLo: Fr;
  eHi: Fr;
}

export interface NoteData {
  amount: Fr;
  owner: AztecAddress;
  randomness: Fr;
}

export interface SpendValidationData {
  note: NoteData;
  ownerAddressPreimage: CompleteAddress;
  masterNullifierSecretKey: GrumpkinScalar;
  creationEffects: TxEffect;
  hints: AncestorEffectsHints;
  signature: GrumpkinPoseidonSignature;
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
}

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

/**
 * An L2 -> L1 exit the TEE attests the operation emitted. The TEE derives the content
 * hash from (l1Recipient, amount) internally; callers only need to pass the preimage.
 */
export interface OutboxExit {
  l1Recipient: EthAddress;
  amount: bigint;
}

/**
 * Bridge identity bound at signer construction time: every operation this signer
 * attests to is implicitly tied to this bridge, so callers cannot smuggle in a
 * different `l2Bridge`/`l1Portal`/etc. per operation. `l2Bridge` doubles as the
 * token contract address used for note siloing and for the `tokenAddress` slot
 * in the signed preimage.
 *
 * `constantSecret` is the L2-side preimage (typically `Fr.ZERO` for the oxide bridge);
 * `constantSecretHash = computeSecretHash(constantSecret)` is cached to avoid recomputing
 * per deposit. The TEE uses `constantSecret` to derive the claim nullifier that folds
 * into the signed `requiredNullifiers` preimage slot.
 */
export interface BridgeContext {
  l1Portal: EthAddress;
  l1ChainId: bigint;
  l2Bridge: AztecAddress;
  rollupVersion: bigint;
  constantSecret: Fr;
  constantSecretHash: Fr;
}

export interface TokenOperation {
  anchorBlockHeader: BlockHeader;
  spentNotes: SpendValidationData[];
  createdNotes: NoteData[];
  deposits: DepositClaim[];
  exits: OutboxExit[];
}

/**
 * Output of `signTokenOperation`. Named so `signExitFinalization` can accept it
 * directly as `initiation` without the caller having to spread the fields.
 */
export interface SignTokenOperationOutput {
  signatures: GrumpkinPoseidonSignature[];
  exitSignatures: GrumpkinPoseidonSignature[];
  requiredNullifiers: Tuple<Fr, typeof MAX_EFFECTS>;
  teeNotes: Tuple<Fr, typeof MAX_EFFECTS>;
  exitMessageHashes: Tuple<Fr, typeof MAX_EXITS>;
}

export interface ExitFinalizationInput {
  archiveRoot: Fr;
  creationEffects: TxEffect;
  hints: AncestorEffectsHints;
  signature: GrumpkinPoseidonSignature;
  exit: OutboxExit;
  // Path to check that the tx.anchorBlockHash in metadata is a member of archive root
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
}

export interface ExitFinalizationOutput {
  /**
   * Opaque 32-byte nullifier key L1 uses via `$isWithdrawalSpent`. Derived as
   * `sha256(TeeSignedData(EXIT, ...).toFields())` so it is unique per
   * (operation, exitIndex) - the first TEE binding.
   */
  initiationDigest: Buffer;
  /** 32-byte outbox-leaf hash for the exit, same value L1 rebuilds from the withdraw params. */
  messageHash: Buffer;
  /** 32-byte ECDSA preimage hash `TEEPortal.withdraw` recomputes. */
  finalDigest: Buffer;
  /** 65-byte (r || s || v) ECDSA signature the portal recovers. */
  signature: Buffer;
}

/**
 * Input to `signForcedExitFinalization`.
 *
 * `operation` must contain the notes being exited as `spentNotes`, and must not
 * contain created notes, deposits, or L2->L1 exits. The signer validates those
 * spent notes the same way it validates a normal spend, then signs the forced
 * exit value that L1 will release.
 */
export interface ForcedExitFinalizationInput {
  operation: TokenOperation;
  archiveRoot: Fr;
  amount: bigint;
  recipient: EthAddress;
  anchorBlockHashMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  /** Low-nullifier witnesses, ordered by the spend nullifiers emitted by `operation.spentNotes`. */
  lowNullifierMembershipWitnesses: NullifierMembershipWitness[];
}

export interface ForcedExitFinalizationOutput {
  /** Active source nullifiers to pass to `TEEPortal.withdrawFrozenNotes`. */
  nullifiers: Buffer[];
  /** Public inputs signed for L1 and passed to the Noir verifier. */
  publicInputs: Buffer[];
  /** 32-byte ECDSA preimage hash `TEEPortal.withdrawFrozenNotes` recomputes. */
  finalDigest: Buffer;
  /** 65-byte (r || s || v) ECDSA signature the portal recovers. */
  signature: Buffer;
}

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
    public readonly requiredNullifiers: Tuple<Fr, typeof MAX_EFFECTS>,
    public readonly committedSiloedNoteHashes: Tuple<Fr, typeof MAX_EFFECTS>,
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

  withBridgeContext(bridgeContext: BridgeContext): TeeSigner;
  signTokenOperation(operation: TokenOperation, mintBypass: boolean): Promise<SignTokenOperationOutput>;
  signExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput>;
  signFrozenExitFinalization(input: ExitFinalizationInput): Promise<ExitFinalizationOutput>;
  signForcedExitFinalization(input: ForcedExitFinalizationInput): Promise<ForcedExitFinalizationOutput>;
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
