import {
  BLOBS_PER_CHECKPOINT,
  FIELDS_PER_BLOB,
  L1_TO_L2_MSG_TREE_HEIGHT,
  MAX_L2_TO_L1_MSGS_PER_TX,
  MAX_NOTE_HASHES_PER_TX,
  MAX_NULLIFIERS_PER_TX,
} from '@aztec/constants';

import { describe, expect, it } from '@jest/globals';

import { MAX_FROZEN_NOTES_PER_REFUND } from './oxide_constants.gen.js';
import {
  FrozenNotesRefundFinalizationInputSchema,
  SpendValidationDataSchema,
  TokenOperationSchema,
  TxEffectsHintsSchema,
  WithdrawalFinalizationInputSchema,
} from './types.js';

// A malicious caller can send arrays long enough that per-element Zod validation blows the error message past V8's max
// string length. The bounded-array caps reject an over-length array up front, before any element is validated,
// matching the protocol limits the signer enforces at runtime.
describe('attacker-controlled array caps', () => {
  it('rejects over-length TokenOperation arrays before validating elements', async () => {
    await expect(
      TokenOperationSchema.parseAsync({
        spentNotes: new Array(MAX_NULLIFIERS_PER_TX + 1).fill(null),
        createdNotes: [],
        deposits: [],
        withdrawals: [],
      }),
    ).rejects.toThrow(`spentNotes has ${MAX_NULLIFIERS_PER_TX + 1} entries, exceeds max ${MAX_NULLIFIERS_PER_TX}`);
  });

  it('caps each TokenOperation array at its own protocol limit', async () => {
    const cases: Array<[string, number]> = [
      ['createdNotes', MAX_NOTE_HASHES_PER_TX],
      ['deposits', MAX_NULLIFIERS_PER_TX],
      ['withdrawals', MAX_L2_TO_L1_MSGS_PER_TX],
    ];
    for (const [field, max] of cases) {
      const op = {
        spentNotes: [],
        createdNotes: [],
        deposits: [],
        withdrawals: [],
        [field]: new Array(max + 1).fill(null),
      };
      await expect(TokenOperationSchema.parseAsync(op)).rejects.toThrow(
        `${field} has ${max + 1} entries, exceeds max ${max}`,
      );
    }
  });

  it('caps FrozenNotesRefundFinalization arrays at MAX_FROZEN_NOTES_PER_REFUND', async () => {
    const over = new Array(MAX_FROZEN_NOTES_PER_REFUND + 1).fill(null);
    await expect(FrozenNotesRefundFinalizationInputSchema.parseAsync({ notes: over })).rejects.toThrow(
      `notes has ${MAX_FROZEN_NOTES_PER_REFUND + 1} entries, exceeds max ${MAX_FROZEN_NOTES_PER_REFUND}`,
    );
  });
});

// `TxEffect.schema` and the log schemas nested in it parse their inner arrays through raw `z.array(...)`, so the
// top-level caps above don't cover the tx effects carried inside a spend / withdrawal. A cumulative element-count
// ceiling rejects those before Zod validates any element.
describe('nested tx-effect element caps', () => {
  const MAX = FIELDS_PER_BLOB * BLOBS_PER_CHECKPOINT;

  it('rejects an over-length blockTxEffects array before validating elements', async () => {
    await expect(TxEffectsHintsSchema.parseAsync({ blockTxEffects: new Array(MAX + 1).fill(null) })).rejects.toThrow(
      `nested arrays exceed ${MAX} total elements`,
    );
  });

  it('rejects an over-length array nested inside a spend creationEffects', async () => {
    await expect(
      SpendValidationDataSchema.parseAsync({ creationEffects: { noteHashes: new Array(MAX + 1).fill(0) } }),
    ).rejects.toThrow(`nested arrays exceed ${MAX} total elements`);
  });

  it('rejects an over-length array nested inside a withdrawal creationEffects', async () => {
    await expect(
      WithdrawalFinalizationInputSchema.parseAsync({ creationEffects: { nullifiers: new Array(MAX + 1).fill(0) } }),
    ).rejects.toThrow(`nested arrays exceed ${MAX} total elements`);
  });

  it('rejects an over-length deposit siblingPath before validating elements', async () => {
    const op = {
      spentNotes: [],
      createdNotes: [],
      deposits: [{ siblingPath: new Array(L1_TO_L2_MSG_TREE_HEIGHT + 1).fill(0) }],
      withdrawals: [],
    };
    await expect(TokenOperationSchema.parseAsync(op)).rejects.toThrow(
      `nested arrays exceed ${L1_TO_L2_MSG_TREE_HEIGHT} total elements`,
    );
  });
});
