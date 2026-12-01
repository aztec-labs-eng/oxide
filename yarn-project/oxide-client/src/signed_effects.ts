import { computeNoteHashNonce, computeUniqueNoteHash } from '@aztec-labs/stdlib/hash';
import type { PrivateKernelTailCircuitPublicInputs } from '@aztec-labs/stdlib/kernel';

import type { SignTokenOperationOutput } from '@oxide/oxide-lib/types.js';

/** The part of a proven tx's private kernel tail output that a client compares with the lists that the enclave signed. */
export type ProvenTxEffects = Pick<
  PrivateKernelTailCircuitPublicInputs,
  'forPublic' | 'getNonEmptyNullifiers' | 'getNonEmptyNoteHashes'
>;

/**
 * The tx does not publish what the enclave signed for it. A recipient rejects every note of this tx, but the tx still
 * consumes its inputs.
 */
export class SignOutputMismatchError extends Error {
  override readonly name = 'SignOutputMismatchError';
}

/**
 * Throws a {@link SignOutputMismatchError} unless the proven tx publishes each required nullifier of `signOutput` and
 * creates each signed note exactly once, as the recipient checks in `validation.nr` require. The proof of a tx can
 * select inputs that differ from those of the simulation that the enclave signed, for example when a deposit is
 * recorded between the two. A client calls this on its proven tx (`TxProvingResult.publicInputs`) before it sends the
 * tx.
 *
 * A private-only tx publishes each note hash as its tail outputs it: unique at its index. A tx with a public phase
 * publishes its non-revertible note hashes in the same form. The tail leaves its revertible note hashes siloed, because
 * the AVM makes them unique at indices that public execution decides, so the check compares those as siloed hashes.
 *
 * The message names no nullifier and no note hash, because they are nullifier material.
 */
export async function assertProvenTxCarriesSignOutput(
  tail: ProvenTxEffects,
  signOutput: Pick<SignTokenOperationOutput, 'requiredNullifiers' | 'teeNotes'>,
): Promise<void> {
  const { requiredNullifiers, teeNotes } = signOutput;
  const nullifiers = tail.getNonEmptyNullifiers();
  const missingNullifiers = requiredNullifiers.filter(
    required => !nullifiers.some(nullifier => nullifier.equals(required)),
  ).length;
  if (missingNullifiers > 0) {
    throw new SignOutputMismatchError(
      `The tx does not publish ${missingNullifiers} of the ${requiredNullifiers.length} required nullifiers`,
    );
  }

  const noteHashes = tail.getNonEmptyNoteHashes();
  const uniqueCount = tail.forPublic
    ? tail.forPublic.nonRevertibleAccumulatedData.noteHashes.filter(noteHash => !noteHash.isZero()).length
    : noteHashes.length;
  const firstNullifier = nullifiers.at(0);
  const nonces = firstNullifier
    ? await Promise.all(noteHashes.slice(0, uniqueCount).map((_, i) => computeNoteHashNonce(firstNullifier, i)))
    : [];
  let notesNotOnce = 0;
  for (const siloedNoteHash of teeNotes) {
    let matches = 0;
    for (const [i, noteHash] of noteHashes.entries()) {
      const nonce = nonces.at(i);
      const created = i >= uniqueCount ? siloedNoteHash : nonce && (await computeUniqueNoteHash(nonce, siloedNoteHash));
      if (created?.equals(noteHash)) {
        matches += 1;
      }
    }
    if (matches !== 1) {
      notesNotOnce += 1;
    }
  }
  if (notesNotOnce > 0) {
    throw new SignOutputMismatchError(
      `The tx does not create ${notesNotOnce} of the ${teeNotes.length} signed notes exactly once`,
    );
  }
}
