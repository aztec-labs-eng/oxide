import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHash } from '@aztec/stdlib/block';

import { buildNoteOperationDigest } from './digest.js';

// Companion to `TeeSignedData TS ↔ Noir parity` in oxide-lib's types.test.ts: same fixtures, same pinned
// digest. That pin covers `TeeSignedData.toFields()` ordering only, so this one pins the builder's
// positional mapping into TeeSignedData, which a mis-ordering would otherwise shift silently on both the
// sign and verify sides at once.
describe('buildNoteOperationDigest parity', () => {
  it('maps its input into the pinned TeeSignedData digest', async () => {
    const digest = await buildNoteOperationDigest({
      anchorBlockHash: new BlockHash(new Fr(1)),
      tokenAddress: AztecAddress.fromFieldUnsafe(new Fr(2)),
      l1Portal: EthAddress.fromField(new Fr(3)),
      siloedNoteHash: new Fr(4),
      requiredNullifiers: [new Fr(5)],
      siloedNoteHashes: [new Fr(4)],
      withdrawalMessageHashes: [new Fr(6)],
    });

    expect(digest.toString()).toMatchInlineSnapshot(
      `"0x1e395fa0122624352da5aeb095d01ff2247573ac02df9e227eb8e00959a8dafb"`,
    );
  });
});
