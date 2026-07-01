import { MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX } from '@aztec/constants';

import { describe, expect, it } from '@jest/globals';

import { MAX_FROZEN_NOTES_PER_REFUND } from './oxide_constants.gen.js';
import { FrozenNotesRefundFinalizationInputSchema, TokenOperationSchema } from './types.js';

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
