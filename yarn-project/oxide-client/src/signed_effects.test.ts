import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { createAztecNodeClient } from '@aztec-labs/aztec.js/node';
import { MAX_NOTE_HASHES_PER_CALL, MAX_NULLIFIERS_PER_CALL, MAX_TX_LIFETIME } from '@aztec-labs/constants';
import { padArrayEnd } from '@aztec-labs/foundation/collection';
import { generateSimulatedProvingResult } from '@aztec-labs/pxe/simulator';
import { siloNoteHash, siloNullifier } from '@aztec-labs/stdlib/hash';
import {
  ClaimedLengthArray,
  NoteHash,
  Nullifier,
  PrivateCircuitPublicInputs,
  type PrivateKernelTailCircuitPublicInputs,
} from '@aztec-labs/stdlib/kernel';
import { HashedValues, PrivateCallExecutionResult, PrivateExecutionResult } from '@aztec-labs/stdlib/tx';

import { beforeAll, describe, expect, it } from '@jest/globals';

import { SignOutputMismatchError, assertProvenTxCarriesSignOutput } from './signed_effects.js';

/** The note hashes and nullifiers of one part of a tx, as the contract emits them, before the kernel silos them. */
interface SideEffects {
  noteHashes?: Fr[];
  nullifiers?: Fr[];
}

/**
 * The tail that Aztec's PXE makes from a private execution of `contract`, with `generateSimulatedProvingResult`, which
 * does what the tail kernel does. The `nonRevertible` side effects come before the min revertible side effect counter,
 * and the `revertible` ones come after it. A tx with a public phase has public calldata. The execution reads no state,
 * so the PXE does not call the node.
 */
async function kernelTail(
  contract: AztecAddress,
  firstNullifier: Fr,
  {
    nonRevertible = {},
    revertible = {},
    publicPhase,
  }: { nonRevertible?: SideEffects; revertible?: SideEffects; publicPhase: boolean },
): Promise<PrivateKernelTailCircuitPublicInputs> {
  const noteHashes: NoteHash[] = [];
  const nullifiers: Nullifier[] = [];
  let counter = 2;
  const emit = ({ noteHashes: hashes = [], nullifiers: values = [] }: SideEffects) => {
    hashes.forEach(value => noteHashes.push(new NoteHash(value, counter++)));
    values.forEach(value => nullifiers.push(new Nullifier(value, Fr.ZERO, counter++)));
  };
  emit(nonRevertible);
  const minRevertibleSideEffectCounter = counter++;
  emit(revertible);

  const publicInputs = PrivateCircuitPublicInputs.empty();
  publicInputs.callContext.contractAddress = contract;
  publicInputs.minRevertibleSideEffectCounter = new Fr(minRevertibleSideEffectCounter);
  publicInputs.noteHashes = new ClaimedLengthArray(
    padArrayEnd(noteHashes, NoteHash.empty(), MAX_NOTE_HASHES_PER_CALL),
    noteHashes.length,
  );
  publicInputs.nullifiers = new ClaimedLengthArray(
    padArrayEnd(nullifiers, Nullifier.empty(), MAX_NULLIFIERS_PER_CALL),
    nullifiers.length,
  );
  const entrypoint = new PrivateCallExecutionResult(
    Buffer.alloc(0),
    Buffer.alloc(0),
    new Map(),
    publicInputs,
    [],
    new Map(),
    [],
    [],
    [],
    [],
    [],
  );
  const execution = new PrivateExecutionResult(
    entrypoint,
    firstNullifier,
    publicPhase ? [await HashedValues.fromCalldata([Fr.random()])] : [],
  );
  const { publicInputs: tail } = await generateSimulatedProvingResult(
    execution,
    () => Promise.resolve('entrypoint'),
    createAztecNodeClient('http://127.0.0.1:1'),
    // The anchor block of the execution is empty, so its timestamp is zero.
    BigInt(MAX_TX_LIFETIME),
  );
  return tail;
}

describe('assertProvenTxCarriesSignOutput', () => {
  const firstNullifier = Fr.random();
  const required = Fr.random();
  const change = Fr.random();
  const recipient = Fr.random();
  let contract: AztecAddress;
  let signed: { requiredNullifier: Fr; change: Fr; recipient: Fr };
  let signOutput: { requiredNullifiers: Fr[]; teeNotes: Fr[] };

  beforeAll(async () => {
    contract = await AztecAddress.random();
    signed = {
      requiredNullifier: await siloNullifier(contract, required),
      change: await siloNoteHash(contract, change),
      recipient: await siloNoteHash(contract, recipient),
    };
    signOutput = { requiredNullifiers: [signed.requiredNullifier], teeNotes: [signed.change, signed.recipient] };
  });

  describe.each([
    [
      'a private-only tx',
      (nullifiers: Fr[], noteHashes: Fr[]) =>
        kernelTail(contract, firstNullifier, { nonRevertible: { nullifiers, noteHashes }, publicPhase: false }),
    ],
    [
      'a tx with a public phase and revertible notes',
      (nullifiers: Fr[], noteHashes: Fr[]) =>
        kernelTail(contract, firstNullifier, {
          nonRevertible: { noteHashes: [Fr.random()] },
          revertible: { nullifiers, noteHashes },
          publicPhase: true,
        }),
    ],
    [
      'a tx with a public phase and non-revertible notes',
      (nullifiers: Fr[], noteHashes: Fr[]) =>
        kernelTail(contract, firstNullifier, {
          nonRevertible: { nullifiers, noteHashes },
          revertible: { noteHashes: [Fr.random()] },
          publicPhase: true,
        }),
    ],
    [
      'a tx with a public phase and notes in both parts',
      (nullifiers: Fr[], noteHashes: Fr[]) =>
        kernelTail(contract, firstNullifier, {
          nonRevertible: { noteHashes: noteHashes.slice(0, -1) },
          revertible: { nullifiers, noteHashes: noteHashes.slice(-1) },
          publicPhase: true,
        }),
    ],
  ])('%s', (_, tail) => {
    it('is accepted when it publishes the required nullifiers and creates each signed note once', async () => {
      const proven = await tail([Fr.random(), required], [Fr.random(), recipient, change]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).resolves.toBeUndefined();
    });

    it('is rejected when it spends other inputs than the ones the enclave signed', async () => {
      const proven = await tail([Fr.random()], [Fr.random(), recipient]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).rejects.toThrow(
        new SignOutputMismatchError('The tx does not publish 1 of the 1 required nullifiers'),
      );
    });

    it('is rejected when it publishes the required nullifiers but not a signed note', async () => {
      const proven = await tail([required], [Fr.random(), recipient]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).rejects.toThrow(
        new SignOutputMismatchError('The tx does not create 1 of the 2 signed notes exactly once'),
      );
    });

    it('is rejected when it creates a signed note twice', async () => {
      const proven = await tail([required], [change, recipient, change]);

      await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).rejects.toThrow(SignOutputMismatchError);
    });
  });

  it('rejects a note hash made unique at another index or with another first nullifier', async () => {
    const privateTx = () =>
      kernelTail(contract, firstNullifier, {
        nonRevertible: { nullifiers: [required], noteHashes: [change, recipient] },
        publicPhase: false,
      });
    const swapped = await privateTx();
    const noteHashes = swapped.forRollup!.end.noteHashes;
    [noteHashes[0], noteHashes[1]] = [noteHashes[1], noteHashes[0]];
    const otherFirstNullifier = await privateTx();
    otherFirstNullifier.forRollup!.end.nullifiers[0] = Fr.random();

    await expect(assertProvenTxCarriesSignOutput(swapped, signOutput)).rejects.toThrow(SignOutputMismatchError);
    await expect(assertProvenTxCarriesSignOutput(otherFirstNullifier, signOutput)).rejects.toThrow(
      SignOutputMismatchError,
    );
  });

  it.each([
    ['with', false],
    ['without', true],
  ])('rejects signed notes that a private-only tx %s nullifiers publishes siloed', async (_, withoutNullifiers) => {
    const proven = await kernelTail(contract, firstNullifier, {
      nonRevertible: { noteHashes: [change, recipient] },
      publicPhase: false,
    });
    proven.forRollup!.end.noteHashes.splice(0, 2, signed.change, signed.recipient);
    if (withoutNullifiers) {
      proven.forRollup!.end.nullifiers.fill(Fr.ZERO);
    }

    await expect(
      assertProvenTxCarriesSignOutput(proven, { requiredNullifiers: [], teeNotes: [signed.change, signed.recipient] }),
    ).rejects.toThrow(new SignOutputMismatchError('The tx does not create 2 of the 2 signed notes exactly once'));
  });

  it('rejects a non-revertible signed note that a tx with a public phase publishes siloed', async () => {
    const proven = await kernelTail(contract, firstNullifier, {
      nonRevertible: { nullifiers: [required], noteHashes: [change] },
      revertible: { noteHashes: [recipient] },
      publicPhase: true,
    });
    proven.forPublic!.nonRevertibleAccumulatedData.noteHashes[0] = signed.change;

    await expect(assertProvenTxCarriesSignOutput(proven, signOutput)).rejects.toThrow(
      new SignOutputMismatchError('The tx does not create 1 of the 2 signed notes exactly once'),
    );
  });

  it('names no nullifier and no note hash in its message', async () => {
    const nullifierMissing = await kernelTail(contract, firstNullifier, { publicPhase: false });
    const noteMissing = await kernelTail(contract, firstNullifier, {
      nonRevertible: { nullifiers: [required] },
      publicPhase: false,
    });

    for (const proven of [nullifierMissing, noteMissing]) {
      const error = await assertProvenTxCarriesSignOutput(proven, signOutput).then(
        () => new Error('resolved'),
        (err: Error) => err,
      );
      expect(error).toBeInstanceOf(SignOutputMismatchError);
      for (const value of [firstNullifier, signed.requiredNullifier, signed.change, signed.recipient]) {
        expect(error.message).not.toContain(value.toString());
      }
    }
  });
});
