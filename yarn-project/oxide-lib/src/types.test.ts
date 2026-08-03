import { Fr } from '@aztec/aztec.js/fields';
import { SpongeBlob } from '@aztec/blob-lib';
import {
  ARCHIVE_HEIGHT,
  L1_TO_L2_MSG_TREE_HEIGHT,
  MAX_L2_TO_L1_MSGS_PER_TX,
  MAX_NOTE_HASHES_PER_TX,
  MAX_NULLIFIERS_PER_TX,
  NULLIFIER_TREE_HEIGHT,
  PUBLIC_DATA_TREE_HEIGHT,
} from '@aztec/constants';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { MembershipWitness } from '@aztec/foundation/trees';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';
import { NullifierMembershipWitness, PublicDataWitness } from '@aztec/stdlib/trees';

import { describe, expect, it } from '@jest/globals';

import { MAX_FROZEN_NOTES_PER_REFUND, TEE_SIG_DOMAIN_NOTE } from './oxide_constants.gen.js';
import {
  FrozenDepositRefundFinalizationInputSchema,
  FrozenNotesRefundFinalizationInputSchema,
  NoteDataSchema,
  TeeSignedData,
  TokenOperationSchema,
  TxEffectsHintsSchema,
  WithdrawalFinalizationInputSchema,
  archiveMembershipWitnessSchema,
  nullifierMembershipWitnessSchema,
  publicDataWitnessSchema,
} from './types.js';

const LEAF_INDEX_BYTES = 32;
const VECTOR_COUNT_BYTES = 4;
const ADDRESS_BYTES = AztecAddress.SIZE_IN_BYTES;
const ADDRESS_HEX_CHARS = 2 + 2 * ADDRESS_BYTES;
const ARCHIVE_BYTES = LEAF_INDEX_BYTES + ARCHIVE_HEIGHT * Fr.SIZE_IN_BYTES;
const NULLIFIER_PATH_BYTES = VECTOR_COUNT_BYTES + NULLIFIER_TREE_HEIGHT * Fr.SIZE_IN_BYTES;
const PUBLIC_DATA_PATH_BYTES = VECTOR_COUNT_BYTES + PUBLIC_DATA_TREE_HEIGHT * Fr.SIZE_IN_BYTES;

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

    await expect(
      WithdrawalFinalizationInputSchema.parseAsync({ hints: { archiveMembershipWitness: bytes(ARCHIVE_BYTES + 1) } }),
    ).rejects.toThrow(`archiveMembershipWitness has ${ARCHIVE_BYTES + 1} bytes, exceeds max ${ARCHIVE_BYTES}`);

    await expect(
      FrozenDepositRefundFinalizationInputSchema.parseAsync({
        lowNullifierMembershipWitness: { siblingPath: bytes(NULLIFIER_PATH_BYTES + 1) },
      }),
    ).rejects.toThrow(`nullifierMembershipWitness.siblingPath has ${NULLIFIER_PATH_BYTES + 1} bytes`);
  });
});

// `jsonStringify` encodes every Buffer as base64, so the base64 branch is the one real clients use — and the one an
// attacker gets for free. A sibling path carries its own element count, which the deserializer walks before anything
// compares it to the tree height, so both the encoded length and the count are pinned before decoding.
describe('attacker-controlled witness buffers', () => {
  const b64 = (buf: Buffer) => buf.toString('base64');
  const vector = (count: number, entries: number) => {
    const buf = Buffer.alloc(VECTOR_COUNT_BYTES + entries * Fr.SIZE_IN_BYTES);
    buf.writeUInt32BE(count, 0);
    return buf;
  };

  it('rejects a sibling path declaring more entries than the tree height', async () => {
    // 153 bytes on the wire; upstream would allocate 2**32 - 1 entries from these four.
    await expect(
      WithdrawalFinalizationInputSchema.parseAsync({
        signerApprovalWitness: { siblingPath: b64(vector(0xffffffff, 0)) },
      }),
    ).rejects.toThrow(`publicDataWitness.siblingPath must be exactly ${PUBLIC_DATA_PATH_BYTES} bytes`);

    // Right length, lying count.
    await expect(
      FrozenDepositRefundFinalizationInputSchema.parseAsync({
        lowNullifierMembershipWitness: { siblingPath: b64(vector(0xffffffff, NULLIFIER_TREE_HEIGHT)) },
      }),
    ).rejects.toThrow(`nullifierMembershipWitness.siblingPath must declare exactly ${NULLIFIER_TREE_HEIGHT} entries`);
  });

  it('rejects an undersized sibling path with a schema error', async () => {
    for (const siblingPath of ['', b64(Buffer.alloc(2))]) {
      await expect(
        WithdrawalFinalizationInputSchema.parseAsync({ signerApprovalWitness: { siblingPath } }),
      ).rejects.toThrow(`publicDataWitness.siblingPath must be exactly ${PUBLIC_DATA_PATH_BYTES} bytes`);
    }
  });

  it('rejects an over-length base64 witness instead of decoding and truncating it', async () => {
    const overlong = b64(Buffer.alloc(ARCHIVE_BYTES + 4 * 1024 * 1024));
    await expect(
      WithdrawalFinalizationInputSchema.parseAsync({ hints: { archiveMembershipWitness: overlong } }),
    ).rejects.toThrow(`archiveMembershipWitness is ${overlong.length} base64 chars`);

    // Just past the cap, so it survives the pre-decode bound and has to be caught on the decoded length.
    await expect(
      WithdrawalFinalizationInputSchema.parseAsync({
        hints: { archiveMembershipWitness: b64(Buffer.alloc(ARCHIVE_BYTES + 1)) },
      }),
    ).rejects.toThrow(`archiveMembershipWitness must be exactly ${ARCHIVE_BYTES} bytes`);
  });

  it('still accepts witnesses encoded the way the client sends them', async () => {
    const roundTrip = (value: unknown) => JSON.parse(jsonStringify(value));

    await expect(
      archiveMembershipWitnessSchema.parseAsync(roundTrip(MembershipWitness.random(ARCHIVE_HEIGHT))),
    ).resolves.toBeInstanceOf(MembershipWitness);
    await expect(publicDataWitnessSchema.parseAsync(roundTrip(PublicDataWitness.random()))).resolves.toBeInstanceOf(
      PublicDataWitness,
    );
    await expect(
      nullifierMembershipWitnessSchema.parseAsync(roundTrip(NullifierMembershipWitness.random())),
    ).resolves.toBeInstanceOf(NullifierMembershipWitness);
  });
});

// Addresses reach the enclave as a hex string or as a byte array. Both encodings are capped on size, and the encoding a
// real client sends still round-trips.
describe('attacker-controlled addresses', () => {
  it('caps address byte arrays before validating bytes', async () => {
    const over = ADDRESS_BYTES + 1;
    await expect(
      TokenOperationSchema.parseAsync({
        spentNotes: [],
        createdNotes: [{ owner: { type: 'Buffer', data: new Array(over).fill(-1) } }],
        deposits: [],
        withdrawals: [],
      }),
    ).rejects.toThrow(`note.owner has ${over} bytes, exceeds max ${ADDRESS_BYTES}`);

    await expect(
      FrozenDepositRefundFinalizationInputSchema.parseAsync({
        l2Recipient: { type: 'Buffer', data: new Array(1024 * 1024).fill(-1) },
      }),
    ).rejects.toThrow(`l2Recipient has ${1024 * 1024} bytes, exceeds max ${ADDRESS_BYTES}`);
  });

  it('caps an over-length address string before matching it', async () => {
    const overlong = `0x${'f'.repeat(4 * 1024 * 1024)}`;
    await expect(FrozenDepositRefundFinalizationInputSchema.parseAsync({ l2Recipient: overlong })).rejects.toThrow(
      `l2Recipient is ${overlong.length} hex chars, exceeds max ${ADDRESS_HEX_CHARS}`,
    );
  });

  it('still accepts addresses encoded the way the client sends them', async () => {
    const note = { amount: Fr.random(), owner: await AztecAddress.random(), randomness: Fr.random() };
    await expect(NoteDataSchema.parseAsync(JSON.parse(jsonStringify(note)))).resolves.toEqual(note);
  });
});

describe('TeeSignedData', () => {
  const build = (requiredNullifiers: Fr[], teeNotes: Fr[], withdrawalMessageHashes: Fr[]) =>
    new TeeSignedData(
      TEE_SIG_DOMAIN_NOTE,
      new BlockHash(new Fr(7)),
      AztecAddress.zero(),
      new Fr(9),
      requiredNullifiers,
      teeNotes,
      withdrawalMessageHashes,
    );

  // Pinned against tee_signed_data_layout_matches_enclave in noir-projects/oxide_token_contract/src/validation.nr. The
  // contract and the enclave build this preimage independently, so drift between them invalidates every signature.
  it('hashes to the same digest as the Noir contract', async () => {
    const data = build([new Fr(11), new Fr(12)], [new Fr(13)], [new Fr(14), new Fr(15), new Fr(16)]);
    expect(data.toFields().length).toBe(143);
    expect((await poseidon2Hash(data.toFields())).toString()).toBe(
      '0x163efaf3521b73b9d3819873e2a430d4a30bd338df475027cbea2c8afc75bd8e',
    );
  });

  // A submitter can emit the signed set's zero padding as an extra element, which leaves the padded storage identical.
  // Only the trailing element count distinguishes the two, so it has to be inside the signed preimage.
  it('serializes a set and the same set plus a trailing zero differently', () => {
    const hashes = [new Fr(1), new Fr(2)];
    expect(build([], [], hashes).toFields()).not.toEqual(build([], [], [...hashes, Fr.zero()]).toFields());
  });

  it('rejects a set larger than its cap', () => {
    const tooMany = Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX + 1 }, (_, i) => new Fr(i + 1));
    expect(() => build([], [], tooMany).toFields()).toThrow(/exceeds max/);
  });
});
