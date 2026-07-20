import { ARCHIVE_HEIGHT } from '@aztec/constants';
import { Fr } from '@aztec/foundation/curves/bn254';
import { GrumpkinScalar } from '@aztec/foundation/curves/grumpkin';
import { EthAddress } from '@aztec/foundation/eth-address';
import { MembershipWitness } from '@aztec/foundation/trees';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import { type BlockHeader, OFFCHAIN_MESSAGE_IDENTIFIER, type OffchainEffect, TxHash } from '@aztec/stdlib/tx';

import { extractMetadata } from '@oxide/oxide-lib/da_extractors.js';
import {
  CLAIM_EFFECT_TYPE,
  INSERTION_EFFECT_TYPE,
  NULLIFICATION_EFFECT_TYPE,
  WITHDRAWAL_EFFECT_TYPE,
} from '@oxide/oxide-lib/oxide_constants.gen.js';
import type {
  DepositClaim,
  K1NoteSignature,
  NoteData,
  OutboxWithdrawal,
  SpendValidationData,
  TokenOperation,
} from '@oxide/oxide-lib/types.js';

import { PermanentError } from './errors.js';
import { produceTxEffectsAtAnchorHints } from './produce_tx_effects_hints.js';
import { fetchSignerApprovalWitness } from './signer_approval.js';

/**
 * Mirror of `NoteStage` from `aztec-nr/aztec/src/note/note_metadata.nr`. A nullification
 * effect carries the stage of the note *relative to the nullification's execution context*:
 *   - `PENDING_SAME_PHASE`: the note was created in this same tx AND in the same execution
 *     phase as the nullification. Such a pair is safe to squash — the kernel makes the note
 *     transient and never inserts it into the tree.
 *   - `PENDING_PREVIOUS_PHASE`: the note was created in this tx in the non-revertible phase
 *     but is being nullified in the revertible phase. Per the upstream docs the note is still
 *     inserted into the tree, so the pair MUST NOT be squashed.
 *   - `SETTLED`: the note was created in a prior tx (lives in the tree). Hydrate normally.
 */
export const NoteStage = {
  PENDING_SAME_PHASE: 1,
  PENDING_PREVIOUS_PHASE: 2,
  SETTLED: 3,
} as const;

// NullificationEffect serialization layout (from effects.nr):
//   [0] typ (u8), [1] amount (u128), [2] owner (AztecAddress), [3] randomness (Field),
//   [4] storage_slot (Field), [5] proven_note_hash (Field), [6] metadata.stage (u8),
//   [7] metadata.maybe_note_nonce (Field),
//   [8..12] signature (s_lo, s_hi, r_lo, r_hi),
//   [12] creation_tx_hash (Field)
const NULLIFICATION_EFFECT_LEN = 13;

// InsertionEffect serialization layout (from effects.nr):
//   [0] typ (u8), [1] amount (u128), [2] owner (AztecAddress), [3] randomness (Field),
//   [4] storage_slot (Field)
const INSERTION_EFFECT_LEN = 5;

// WithdrawalEffect serialization layout (from effects.nr):
//   [0] typ (u8), [1] recipient (EthAddress as Field), [2] amount (u128),
//   [3] processor_tip (u128), [4] prover_tip (u128), [5] randomness (Field)
const WITHDRAWAL_EFFECT_LEN = 6;

// ClaimEffect serialization layout (from effects.nr):
//   [0] typ (u8), [1] recipient (AztecAddress), [2] amount (u128),
//   [3] shared_secret_salt (Field), [4] inbox_index (Field), [5] message_hash (Field)
const CLAIM_EFFECT_LEN = 6;

export interface NullificationEffectData {
  amount: Fr;
  owner: AztecAddress;
  randomness: Fr;
  storageSlot: Fr;
  provenNoteHash: Fr;
  metadataStage: number;
  metadataMaybeNoteNonce: Fr;
  signature: K1NoteSignature;
  /**
   * Hash of the tx that created the note being nullified. Recorded by the recipient's
   * `note_handler` during sync (see oxide_token_contract/src/delivery.nr) and read
   * back in `emit_nullification_effect`. May be `TxHash.ZERO` if the note was created
   * in this same tx (recipient hasn't synced it).
   */
  creationTxHash: TxHash;
}

export interface InsertionEffectData {
  amount: Fr;
  owner: AztecAddress;
  randomness: Fr;
  storageSlot: Fr;
}

export interface ClaimEffectData {
  recipient: AztecAddress;
  amount: bigint;
  sharedSecretSalt: Fr;
  inboxIndex: bigint;
  messageHash: Fr;
}

export interface CollectedTokenEffects {
  nullifiedNotes: NullificationEffectData[];
  createdNotes: NoteData[];
  withdrawals: OutboxWithdrawal[];
  claims: ClaimEffectData[];
  /**
   * Notes whose insertion was squashed against a same-tx, same-phase nullification. The kernel
   * makes these transient (never lands them in the note hash tree), but the contract still
   * executes the insertion path during this tx — which means it still calls `load_signature`.
   * No recipient ever syncs a transient note, so `validate_note` never runs and the signature
   * is never checked. Callers must build a (dummy) capsule for each entry here so the strict-mode
   * `signature.unwrap()` in `AssertedNote::create` finds something.
   */
  squashedTransientNotes: NoteData[];
}

/**
 * Per-spend metadata the caller must supply to hydrate a nullified note into full SpendValidationData.
 * The signature is not here — it comes from the NullificationEffect itself.
 */
export interface SpendMetadata {
  creationTxHash: TxHash;
  ownerAddressPreimage: CompleteAddress;
  masterNullifierHidingKey: GrumpkinScalar;
  /**
   * Owner's master tagging secret key (`tsk_m`). Used by the refund client to produce the
   * second-authorization-factor signature the circuit verifies under `tpk_m`. Not used by the TEE
   * happy-path; live spends authorize through `nhk_m` alone.
   */
  masterTaggingSecretKey: GrumpkinScalar;
}

/** Callback that maps a nullification effect to the spend metadata the TEE needs to sign it. */
export type SpendMetadataResolver = (nullified: NullificationEffectData) => Promise<SpendMetadata>;

/** Key material the TEE needs per deposit claim: the claimant's address preimage and the master nullifier hiding
 *  key that derives the nhk_app keying the deposit-message nullifier. */
export type ClaimantMetadata = Pick<SpendMetadata, 'ownerAddressPreimage' | 'masterNullifierHidingKey'>;

/**
 * Parses offchain effects for the given token contract into nullified and created note data.
 * Pure parsing — no node access, no hints — followed by transient-pair squashing.
 *
 * A create+nullify pair is squashed (dropped from both sides) when:
 *   1. The nullification effect's `creationTxHash` is `TxHash.ZERO` — i.e. the note was
 *      created in this same tx (the recipient's `note_handler` hasn't synced it yet, so
 *      there's no creation tx hash to record).
 *   2. The nullification effect's `metadataStage` is `PENDING_SAME_PHASE` — same execution
 *      phase as the nullification, so the kernel will make the note transient.
 *   3. An insertion effect with matching `(owner, randomness)` exists.
 *
 * The result has matching pairs cancelled out, which makes downstream hydration safe (no
 * attempt to look up creation effects for a `TxHash.ZERO` note that never landed).
 */
export function collectTokenEffects(
  tokenAddress: AztecAddress,
  offchainEffects: OffchainEffect[],
): CollectedTokenEffects {
  // Offchain messages (events delivered via `self.emit(...).deliver_to(_, OFFCHAIN)` and
  // notes delivered via `deliver_offchain_message`) go through the same `emit_offchain_effect`
  // oracle as the token-effect serializations parsed here, but their payload is
  // `[OFFCHAIN_MESSAGE_IDENTIFIER, recipient, ...ciphertext]` — the identifier is a poseidon
  // hash that overflows `Fr.toNumber()` if treated as a u8 effect type. Skip them; they're
  // consumed by the recipient's `process_message` flow, not by the token-effect collector.
  const tokenOffchainEffects = offchainEffects.filter(
    e => e.contractAddress.equals(tokenAddress) && !e.data[0]?.equals(OFFCHAIN_MESSAGE_IDENTIFIER),
  );
  if (tokenOffchainEffects.length === 0) {
    throw new PermanentError(`No offchain effects found for contract ${tokenAddress}`);
  }

  const nullifiedNotes: NullificationEffectData[] = [];
  const createdNotes: NoteData[] = [];
  const withdrawals: OutboxWithdrawal[] = [];
  const claims: ClaimEffectData[] = [];

  for (const effect of tokenOffchainEffects) {
    if (effect.data.length === 0) {
      throw new PermanentError('Empty offchain effect data');
    }

    const typ = effect.data[0].toNumber();
    switch (typ) {
      case NULLIFICATION_EFFECT_TYPE:
        nullifiedNotes.push(parseNullificationEffect(effect.data));
        break;
      case INSERTION_EFFECT_TYPE: {
        const insertion = parseInsertionEffect(effect.data);
        createdNotes.push({
          amount: insertion.amount,
          owner: insertion.owner,
          randomness: insertion.randomness,
        });
        break;
      }
      case WITHDRAWAL_EFFECT_TYPE:
        withdrawals.push(parseWithdrawalEffect(effect.data));
        break;
      case CLAIM_EFFECT_TYPE:
        claims.push(parseClaimEffect(effect.data));
        break;
      default:
        throw new PermanentError(`Unknown effect type ${typ}`);
    }
  }

  const {
    nullifiedNotes: remainingNullified,
    createdNotes: remainingCreated,
    squashedTransientNotes,
  } = squashTransientPairs(nullifiedNotes, createdNotes);

  return {
    nullifiedNotes: remainingNullified,
    createdNotes: remainingCreated,
    withdrawals,
    claims,
    squashedTransientNotes,
  };
}

/**
 * Hydrates collected effects into a full TokenOperation.
 *
 * For each nullified note, this looks up the creation tx's effects, produces ancestry hints against
 * the operation anchor block, extracts the note's anchor-block-hash from the creation metadata, and
 * fetches the archive membership witness needed to prove that anchor-block-hash is an ancestor of
 * the operation anchor block.
 *
 * `spendMetadata` MUST be in the same order and have the same length as `collected.nullifiedNotes`.
 */
export interface PortalAssertions {
  deposits: DepositClaim[];
}

export async function buildTokenOperation(
  node: AztecNode,
  tokenAddress: AztecAddress,
  anchorBlockHeader: BlockHeader,
  collected: CollectedTokenEffects,
  spendMetadata: SpendMetadata[],
  portal?: PortalAssertions,
): Promise<TokenOperation> {
  if (spendMetadata.length !== collected.nullifiedNotes.length) {
    throw new PermanentError(
      `spendMetadata length ${spendMetadata.length} does not match nullifiedNotes length ${collected.nullifiedNotes.length}`,
    );
  }

  const anchorBlockHash = await anchorBlockHeader.hash();

  const spentNotes: SpendValidationData[] = await Promise.all(
    collected.nullifiedNotes.map(async (nullified, i) => {
      const metadata = spendMetadata[i];
      const { effects: creationEffects, hints } = await produceTxEffectsAtAnchorHints(
        node,
        metadata.creationTxHash,
        anchorBlockHash,
      );

      const creationMetadata = extractMetadata(creationEffects);

      // A block's own hash isn't in its own archive, so when the creation's anchor equals the
      // operation's anchor, no real witness exists. The signer short-circuits on equality and
      // never consults the witness, so we stuff in a zero-filled placeholder in that case.
      const anchorBlockHashMembershipWitness = creationMetadata.anchorBlockHash.equals(anchorBlockHash)
        ? MembershipWitness.empty(ARCHIVE_HEIGHT)
        : await node.getBlockHashMembershipWitness(anchorBlockHash, creationMetadata.anchorBlockHash);
      if (!anchorBlockHashMembershipWitness) {
        throw new Error(
          `Creation anchor block ${creationMetadata.anchorBlockHash} is not an ancestor of operation anchor block ${anchorBlockHash}`,
        );
      }

      const signerApprovalWitness = await fetchSignerApprovalWitness(
        node,
        tokenAddress,
        creationMetadata.publicKey(),
        anchorBlockHash,
      );

      return {
        note: {
          amount: nullified.amount,
          owner: nullified.owner,
          randomness: nullified.randomness,
        },
        ownerAddressPreimage: metadata.ownerAddressPreimage,
        masterNullifierHidingKey: metadata.masterNullifierHidingKey,
        hints,
        signature: nullified.signature,
        anchorBlockHashMembershipWitness,
        signerApprovalWitness,
      };
    }),
  );

  return {
    anchorBlockHeader,
    spentNotes,
    createdNotes: collected.createdNotes,
    deposits: portal?.deposits ?? [],
    withdrawals: collected.withdrawals,
  };
}

// -- Helper functions ------------------------------------------------------------

function parseNullificationEffect(data: Fr[]): NullificationEffectData {
  if (data.length !== NULLIFICATION_EFFECT_LEN) {
    throw new PermanentError(`Expected ${NULLIFICATION_EFFECT_LEN} fields for NullificationEffect, got ${data.length}`);
  }
  return {
    amount: data[1],
    owner: AztecAddress.fromFieldUnsafe(data[2]),
    randomness: data[3],
    storageSlot: data[4],
    provenNoteHash: data[5],
    metadataStage: Number(data[6].toBigInt()),
    metadataMaybeNoteNonce: data[7],
    // Wire order matches Noir `k1_verify::Signature { s_lo, s_hi, r_lo, r_hi }`.
    signature: {
      sLo: data[8],
      sHi: data[9],
      rLo: data[10],
      rHi: data[11],
    },
    creationTxHash: TxHash.fromField(data[12]),
  };
}

function parseInsertionEffect(data: Fr[]): InsertionEffectData {
  if (data.length !== INSERTION_EFFECT_LEN) {
    throw new PermanentError(`Expected ${INSERTION_EFFECT_LEN} fields for InsertionEffect, got ${data.length}`);
  }
  return {
    amount: data[1],
    owner: AztecAddress.fromFieldUnsafe(data[2]),
    randomness: data[3],
    storageSlot: data[4],
  };
}

function parseWithdrawalEffect(data: Fr[]): OutboxWithdrawal {
  if (data.length !== WITHDRAWAL_EFFECT_LEN) {
    throw new PermanentError(`Expected ${WITHDRAWAL_EFFECT_LEN} fields for WithdrawalEffect, got ${data.length}`);
  }
  return {
    l1Recipient: EthAddress.fromField(data[1]),
    amount: data[2].toBigInt(),
    processorTip: data[3].toBigInt(),
    proverTip: data[4].toBigInt(),
    randomness: data[5],
  };
}

function parseClaimEffect(data: Fr[]): ClaimEffectData {
  if (data.length !== CLAIM_EFFECT_LEN) {
    throw new PermanentError(`Expected ${CLAIM_EFFECT_LEN} fields for ClaimEffect, got ${data.length}`);
  }
  return {
    recipient: AztecAddress.fromFieldUnsafe(data[1]),
    amount: data[2].toBigInt(),
    sharedSecretSalt: data[3],
    inboxIndex: data[4].toBigInt(),
    messageHash: data[5],
  };
}

/**
 * Splits notes into three buckets
 *   - `nullifiedNotes`: not squashed nullifications — real spends to sign.
 *   - `createdNotes`: not squashed created notes — real notes that land in the tree.
 *   - `squashedTransientNotes`: squashed note — never gets into the tree. We still need to return it here as token
 *     execution will still need to process it (squashing happens later in kernels) and `load_signature` gets called,
 *     so callers must supply a dummy capsule for each.
 */
function squashTransientPairs(
  nullifiedNotes: NullificationEffectData[],
  createdNotes: NoteData[],
): Pick<CollectedTokenEffects, 'nullifiedNotes' | 'createdNotes' | 'squashedTransientNotes'> {
  const insertionsByKey = new Map<string, number[]>();
  createdNotes.forEach((note, i) => {
    const key = noteKey(note);
    const list = insertionsByKey.get(key) ?? [];
    list.push(i);
    insertionsByKey.set(key, list);
  });
  const squashedInsertionIndices = new Set<number>();
  const remainingNullified: NullificationEffectData[] = [];

  for (const nullified of nullifiedNotes) {
    if (!nullified.creationTxHash.equals(TxHash.zero())) {
      // Settled (prior-tx) note — hydrate normally.
      remainingNullified.push(nullified);
      continue;
    }
    if (nullified.metadataStage !== NoteStage.PENDING_SAME_PHASE) {
      // Cross-phase pending: the note is still inserted into the tree even though it's
      // nullified in this tx. Not squashable. The oxide_token_contract doesn't currently
      // produce this combo (all ops run in a single phase), so this is a guardrail.
      throw new PermanentError(
        `Cannot squash nullification with creationTxHash=ZERO and metadataStage=${nullified.metadataStage}: ` +
          `only PENDING_SAME_PHASE (${NoteStage.PENDING_SAME_PHASE}) is supported`,
      );
    }
    const key = noteKey(nullified);
    const candidates = insertionsByKey.get(key) ?? [];
    const matchIndex = candidates.find(i => !squashedInsertionIndices.has(i));
    if (matchIndex === undefined) {
      throw new PermanentError(
        `Nullification with creationTxHash=ZERO has no matching insertion ` +
          `(owner=${nullified.owner}, randomness=${nullified.randomness})`,
      );
    }
    squashedInsertionIndices.add(matchIndex);
  }

  const remainingCreated: NoteData[] = [];
  const squashedTransientNotes: NoteData[] = [];
  createdNotes.forEach((note, i) => {
    (squashedInsertionIndices.has(i) ? squashedTransientNotes : remainingCreated).push(note);
  });
  return {
    nullifiedNotes: remainingNullified,
    createdNotes: remainingCreated,
    squashedTransientNotes,
  };
}

function noteKey({ owner, randomness, amount }: { owner: AztecAddress; randomness: Fr; amount: Fr }): string {
  return `${owner.toString()}:${randomness.toString()}${amount}`;
}
