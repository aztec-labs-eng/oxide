import { SpongeBlob } from '@aztec/blob-lib';
import {
  ARCHIVE_HEIGHT,
  L1_TO_L2_MSG_TREE_HEIGHT,
  MAX_L2_TO_L1_MSGS_PER_TX,
  MAX_NOTE_HASHES_PER_TX,
  MAX_NULLIFIERS_PER_TX,
  NULLIFIER_TREE_HEIGHT,
} from '@aztec/constants';

import { describe, expect, it } from '@jest/globals';

import { MAX_FROZEN_NOTES_PER_REFUND } from './oxide_constants.gen.js';
import {
  FrozenDepositRefundFinalizationInputSchema,
  FrozenNotesRefundFinalizationInputSchema,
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

  it('rejects an over-length blockBlobFields array before validating elements', async () => {
    const over = new Array(SpongeBlob.MAX_FIELDS + 1).fill(null);
    await expect(TxEffectsHintsSchema.parseAsync({ blockBlobFields: over })).rejects.toThrow(
      `blockBlobFields has ${SpongeBlob.MAX_FIELDS + 1} entries, exceeds max ${SpongeBlob.MAX_FIELDS}`,
    );
  });

  it('rejects an over-length deposit siblingPath before validating elements', async () => {
    const op = {
      spentNotes: [],
      createdNotes: [],
      deposits: [{ siblingPath: new Array(L1_TO_L2_MSG_TREE_HEIGHT + 1).fill(0) }],
      withdrawals: [],
    };
    await expect(TokenOperationSchema.parseAsync(op)).rejects.toThrow(
      `siblingPath has ${L1_TO_L2_MSG_TREE_HEIGHT + 1} entries, exceeds max ${L1_TO_L2_MSG_TREE_HEIGHT}`,
    );
  });

  // Witness buffers arrive as `{ type: 'Buffer', data: [...] }`, whose bytes upstream validates one at a time.
  it('caps witness buffer byte arrays before validating bytes', async () => {
    const bytes = (n: number) => ({ type: 'Buffer', data: new Array(n).fill(-1) });
    const archiveMax = 32 + ARCHIVE_HEIGHT * 32;
    const nullifierMax = 4 + NULLIFIER_TREE_HEIGHT * 32;

    await expect(
      WithdrawalFinalizationInputSchema.parseAsync({ hints: { archiveMembershipWitness: bytes(archiveMax + 1) } }),
    ).rejects.toThrow(`archiveMembershipWitness has ${archiveMax + 1} bytes, exceeds max ${archiveMax}`);

    await expect(
      FrozenDepositRefundFinalizationInputSchema.parseAsync({
        lowNullifierMembershipWitness: { siblingPath: bytes(nullifierMax + 1) },
      }),
    ).rejects.toThrow(`nullifierMembershipWitness.siblingPath has ${nullifierMax + 1} bytes`);
  });
});
