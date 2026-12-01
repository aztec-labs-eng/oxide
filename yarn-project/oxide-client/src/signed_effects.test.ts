import { Fr } from '@aztec-labs/aztec.js/fields';
import { computeNoteHashNonce, computeUniqueNoteHash } from '@aztec-labs/stdlib/hash';

import { describe, expect, it } from '@jest/globals';

import { type ProvenTxEffects, SignOutputMismatchError, assertProvenTxCarriesSignOutput } from './signed_effects.js';

/** Each siloed note hash made unique at its own index, with the nonce of `firstNullifier`. */
function uniqueAtIndex(firstNullifier: Fr, siloedNoteHashes: Fr[]): Promise<Fr[]> {
  return Promise.all(
    siloedNoteHashes.map(async (siloed, i) =>
      computeUniqueNoteHash(await computeNoteHashNonce(firstNullifier, i), siloed),
    ),
  );
}

/** The tail of a private-only tx: each note hash unique at its index. */
async function privateTail(
  nullifiers: Fr[],
  siloedNoteHashes: Fr[],
  firstNullifier = nullifiers[0],
): Promise<ProvenTxEffects> {
  const noteHashes = await uniqueAtIndex(firstNullifier, siloedNoteHashes);
  return { forPublic: undefined, getNonEmptyNullifiers: () => nullifiers, getNonEmptyNoteHashes: () => noteHashes };
}

/** The tail of a tx with a public phase: the non-revertible note hashes unique at their index, the revertible ones siloed. */
async function publicTail(nullifiers: Fr[], nonRevertible: Fr[], revertible: Fr[]): Promise<ProvenTxEffects> {
  const unique = await uniqueAtIndex(nullifiers[0], nonRevertible);
  const forPublic = { nonRevertibleAccumulatedData: { noteHashes: [...unique, Fr.ZERO] } };
  return {
    forPublic: forPublic as unknown as ProvenTxEffects['forPublic'],
    getNonEmptyNullifiers: () => nullifiers,
    getNonEmptyNoteHashes: () => [...unique, ...revertible],
  };
}

describe('assertProvenTxCarriesSignOutput', () => {
  const firstNullifier = Fr.random();
  const required = Fr.random();
  const change = Fr.random();
  const recipient = Fr.random();
  const signOutput = { requiredNullifiers: [required], teeNotes: [change, recipient] };

  describe.each([
    ['a private-only tx', (nullifiers: Fr[], notes: Fr[]) => privateTail(nullifiers, notes)],
    [
      'a tx with a public phase and revertible notes',
      (nullifiers: Fr[], notes: Fr[]) => publicTail(nullifiers, [Fr.random()], notes),
    ],
    [
      'a tx with a public phase and non-revertible notes',
      (nullifiers: Fr[], notes: Fr[]) => publicTail(nullifiers, notes, [Fr.random()]),
    ],
  ])('%s', (_, tail) => {
    it('is accepted when it publishes the required nullifiers and creates each signed note once', async () => {
      const proven = await tail([firstNullifier, Fr.random(), required], [Fr.random(), recipient, change]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).resolves.toBeUndefined();
    });

    it('is rejected when it spends other inputs than the ones the enclave signed', async () => {
      const proven = await tail([firstNullifier, Fr.random()], [Fr.random(), recipient]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).rejects.toThrow(
        new SignOutputMismatchError('The tx does not publish 1 of the 1 required nullifiers'),
      );
    });

    it('is rejected when it publishes the required nullifiers but not a signed note', async () => {
      const proven = await tail([firstNullifier, required], [Fr.random(), recipient]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).rejects.toThrow(
        new SignOutputMismatchError('The tx does not create 1 of the 2 signed notes exactly once'),
      );
    });

    it('is rejected when it creates a signed note twice', async () => {
      const proven = await tail([firstNullifier, required], [change, recipient, change]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).rejects.toThrow(SignOutputMismatchError);
    });
  });

  it('rejects a note hash made unique at another index or with another first nullifier', async () => {
    const [recipientAtZero, changeAtZero] = await Promise.all([
      uniqueAtIndex(firstNullifier, [recipient]),
      uniqueAtIndex(firstNullifier, [change]),
    ]);
    const shifted: ProvenTxEffects = {
      forPublic: undefined,
      getNonEmptyNullifiers: () => [firstNullifier, required],
      getNonEmptyNoteHashes: () => [...recipientAtZero, ...changeAtZero],
    };
    const otherTx = await privateTail([Fr.random(), required], [change, recipient], firstNullifier);

    await expect(assertProvenTxCarriesSignOutput(shifted, signOutput)).rejects.toThrow(SignOutputMismatchError);
    await expect(assertProvenTxCarriesSignOutput(otherTx, signOutput)).rejects.toThrow(SignOutputMismatchError);
  });

  it.each([
    ['with', [firstNullifier, required]],
    ['without', []],
  ])('rejects signed notes that a private-only tx %s nullifiers publishes siloed', async (_, nullifiers) => {
    const proven: ProvenTxEffects = {
      forPublic: undefined,
      getNonEmptyNullifiers: () => nullifiers,
      getNonEmptyNoteHashes: () => [change, recipient],
    };

    await expect(
      assertProvenTxCarriesSignOutput(proven, { requiredNullifiers: [], teeNotes: [change, recipient] }),
    ).rejects.toThrow(new SignOutputMismatchError('The tx does not create 2 of the 2 signed notes exactly once'));
  });

  it('rejects a non-revertible signed note that a tx with a public phase publishes siloed', async () => {
    const proven = await publicTail([firstNullifier, required], [Fr.random()], []);
    const siloedFirst: ProvenTxEffects = { ...proven, getNonEmptyNoteHashes: () => [change, recipient] };

    await expect(assertProvenTxCarriesSignOutput(siloedFirst, signOutput)).rejects.toThrow(
      new SignOutputMismatchError('The tx does not create 1 of the 2 signed notes exactly once'),
    );
  });

  it('names no nullifier and no note hash in its message', async () => {
    const nullifierMissing = await privateTail([firstNullifier], []);
    const noteMissing = await privateTail([firstNullifier, required], []);

    for (const proven of [nullifierMissing, noteMissing]) {
      const error = await assertProvenTxCarriesSignOutput(proven, signOutput).then(
        () => new Error('resolved'),
        (err: Error) => err,
      );
      expect(error).toBeInstanceOf(SignOutputMismatchError);
      for (const value of [firstNullifier, required, change, recipient]) {
        expect(error.message).not.toContain(value.toString());
      }
    }
  });
});
