import { ARCHIVE_HEIGHT, DomainSeparator } from '@aztec-labs/constants';
import { makeTuple } from '@aztec-labs/foundation/array';
import { BlockNumber, SlotNumber, TreeLeafIndex } from '@aztec-labs/foundation/branded-types';
import { poseidon2HashWithSeparator } from '@aztec-labs/foundation/crypto/poseidon';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { jsonStringify } from '@aztec-labs/foundation/json-rpc';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import { AppendOnlyTreeSnapshot } from '@aztec-labs/stdlib/trees';
import { BlockHeader, GlobalVariables, TxEffect, computeTxEffectMembershipWitness } from '@aztec-labs/stdlib/tx';

import { testConstrained } from '@oxide/oxide-lib/constrained.js';
import { type TxEffectsHints, TxEffectsHintsSchema } from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';

import {
  verifyAndDecodeArchivedTxEffects,
  verifyAndDecodeTxEffectsAtAnchor,
  verifyTxEffectInBlock,
} from './verify_and_decode_tx_effects.js';

/** Makes a real archive proof with one selected leaf and fixed siblings. */
async function archiveProof(header: BlockHeader) {
  const siblingPath = makeTuple(ARCHIVE_HEIGHT, () => Fr.ZERO);
  const leafIndex = BigInt(header.getBlockNumber());
  let index = leafIndex;
  let root = new Fr((await header.hash()).toBuffer());
  for (const sibling of siblingPath) {
    const pair = (index & 1n) === 0n ? [root, sibling] : [sibling, root];
    root = await poseidon2HashWithSeparator(pair, DomainSeparator.MERKLE_HASH);
    index >>= 1n;
  }
  return { root, witness: new MembershipWitness(ARCHIVE_HEIGHT, leafIndex, siblingPath) };
}

const FULL_TX_SHAPE = {
  numNoteHashes: 2,
  numNullifiers: 2,
  numL2ToL1Msgs: 1,
  numPublicDataWrites: 1,
  numPrivateLogs: 1,
  numPublicCallsPerTx: 1,
  numPublicLogsPerCall: 1,
  numContractClassLogs: 1,
};

/** A block of random txs whose header commits to their tx effects tree, with the hints for the tx at `txIndex`. */
async function makeBlock(numTxs: number, txIndex: number, shape: Parameters<typeof TxEffect.random>[0] = {}) {
  const txs = await Promise.all(
    Array.from({ length: numTxs }, () => TxEffect.random({ maxEffects: 2, numPublicCallsPerTx: 0, ...shape })),
  );
  const witness = await computeTxEffectMembershipWitness(txs, txIndex);
  const txBlockHeader = BlockHeader.empty({
    txEffectsTreeRoot: witness.root,
    globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(3), slotNumber: SlotNumber(2) }),
  });
  const hints: TxEffectsHints = {
    txBlockHeader,
    txBlobFields: txs[txIndex].toBlobFields(),
    leafIndex: witness.leafIndex,
    siblingPath: witness.siblingPath.toFields(),
  };
  return { txs, hints };
}

function verifyAtAnchor(hints: TxEffectsHints) {
  return verifyAndDecodeTxEffectsAtAnchor(
    { txEffectsHints: hints, anchorRelation: { kind: 'txBlockIsAnchor' } },
    testConstrained(hints.txBlockHeader),
  );
}

function verifyInBlock(hints: TxEffectsHints) {
  return verifyTxEffectInBlock(hints, testConstrained(hints.txBlockHeader));
}

describe('tx effects tree proof', () => {
  it.each([
    { numTxs: 1, txIndex: 0 },
    { numTxs: 2, txIndex: 1 },
    { numTxs: 5, txIndex: 0 },
    { numTxs: 5, txIndex: 4 },
  ])('verifies tx $txIndex of a $numTxs-tx block at the anchor', async ({ numTxs, txIndex }) => {
    const { txs, hints } = await makeBlock(numTxs, txIndex);
    const parsed = await TxEffectsHintsSchema.parseAsync(JSON.parse(jsonStringify(hints)));
    const effect = await verifyAtAnchor(parsed);
    expect(effect.toBuffer()).toEqual(txs[txIndex].toBuffer());
  });

  it('verifies a tx with every effect category populated', async () => {
    const { txs, hints } = await makeBlock(3, 1, FULL_TX_SHAPE);
    const parsed = await TxEffectsHintsSchema.parseAsync(JSON.parse(jsonStringify(hints)));
    const effect = await verifyAtAnchor(parsed);
    expect(effect.toBuffer()).toEqual(txs[1].toBuffer());
  });

  it('verifies effects through both archive-proof entry points', async () => {
    const { txs, hints } = await makeBlock(3, 2);
    const proof = await archiveProof(hints.txBlockHeader);
    const anchorBlockHeader = BlockHeader.empty({
      lastArchive: new AppendOnlyTreeSnapshot(proof.root, TreeLeafIndex(4)),
      globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(4), slotNumber: SlotNumber(3) }),
    });

    const atAnchor = await verifyAndDecodeTxEffectsAtAnchor(
      {
        txEffectsHints: hints,
        anchorRelation: { kind: 'txBlockIsAncestorOfAnchor', archiveMembershipWitness: proof.witness },
      },
      testConstrained(anchorBlockHeader),
    );
    expect(atAnchor.toBuffer()).toEqual(txs[2].toBuffer());

    const archived = await verifyAndDecodeArchivedTxEffects(
      { archiveMembershipWitness: proof.witness, txEffectsHints: hints },
      testConstrained(proof.root),
    );
    expect(archived.txEffect.toBuffer()).toEqual(txs[2].toBuffer());
    expect(archived.txBlockHeader).toBe(hints.txBlockHeader);
  });

  it('rejects a tx block that is neither the anchor nor its ancestor', async () => {
    const { hints } = await makeBlock(2, 0);
    const other = BlockHeader.empty({
      globalVariables: GlobalVariables.empty({ blockNumber: BlockNumber(9), slotNumber: SlotNumber(9) }),
    });
    await expect(
      verifyAndDecodeTxEffectsAtAnchor(
        { txEffectsHints: hints, anchorRelation: { kind: 'txBlockIsAnchor' } },
        testConstrained(other),
      ),
    ).rejects.toThrow('differs from the anchor block hash');
    const proof = await archiveProof(other);
    await expect(
      verifyAndDecodeArchivedTxEffects(
        { archiveMembershipWitness: proof.witness, txEffectsHints: hints },
        testConstrained(proof.root),
      ),
    ).rejects.toThrow('Membership witness verification failed for block hash');
  });

  it('rejects a header whose tx effects tree root differs', async () => {
    const { hints } = await makeBlock(2, 0);
    hints.txBlockHeader = BlockHeader.empty({
      txEffectsTreeRoot: Fr.random(),
      globalVariables: hints.txBlockHeader.globalVariables,
    });
    await expect(verifyInBlock(hints)).rejects.toThrow('tx effects tree leaf');
  });

  it('rejects a tampered field in every effect category', async () => {
    const { txs, hints } = await makeBlock(2, 0, FULL_TX_SHAPE);
    const tx = txs[0];
    // Offsets into the tx blob fields: start marker, tx hash, fee, then the categories in blob order.
    const noteHashes = 3;
    const nullifiers = noteHashes + tx.noteHashes.length;
    const l2ToL1Msgs = nullifiers + tx.nullifiers.length;
    const publicDataWrites = l2ToL1Msgs + tx.l2ToL1Msgs.length;
    const privateLogs = publicDataWrites + 2 * tx.publicDataWrites.length;
    const publicLogs = privateLogs + tx.privateLogs.reduce((acc, log) => acc + 1 + log.emittedLength, 0);
    const contractClassLog = hints.txBlobFields.length - 1;
    const offsets = {
      txHash: 1,
      transactionFee: 2,
      noteHashes,
      nullifiers,
      l2ToL1Msgs,
      publicDataWrites,
      privateLogFields: privateLogs + 1,
      publicLogs,
      contractClassLog,
    };
    expect(publicLogs).toBeLessThan(contractClassLog);
    const accepted: string[] = [];
    for (const [category, offset] of Object.entries(offsets)) {
      const tampered = { ...hints, txBlobFields: [...hints.txBlobFields] };
      tampered.txBlobFields[offset] = tampered.txBlobFields[offset].add(Fr.ONE);
      await verifyInBlock(tampered).then(
        () => accepted.push(category),
        () => undefined,
      );
    }
    expect(accepted).toEqual([]);
  });

  it('rejects a tampered start marker', async () => {
    const { hints } = await makeBlock(2, 0, FULL_TX_SHAPE);
    const tampered = { ...hints, txBlobFields: [...hints.txBlobFields] };
    tampered.txBlobFields[0] = tampered.txBlobFields[0].add(Fr.ONE);
    await expect(verifyInBlock(tampered)).rejects.toThrow();
  });

  it('rejects trailing and missing fields', async () => {
    const { hints } = await makeBlock(2, 0);
    await expect(verifyInBlock({ ...hints, txBlobFields: [...hints.txBlobFields, Fr.ZERO] })).rejects.toThrow(
      'Failed to decode tx blob fields',
    );
    await expect(verifyInBlock({ ...hints, txBlobFields: hints.txBlobFields.slice(0, -1) })).rejects.toThrow(
      'Failed to decode tx blob fields',
    );
    await expect(verifyInBlock({ ...hints, txBlobFields: [] })).rejects.toThrow('Failed to decode tx blob fields');
  });

  it('rejects the fields of one tx with the path of another', async () => {
    const { txs, hints } = await makeBlock(3, 1);
    await expect(verifyInBlock({ ...hints, txBlobFields: txs[2].toBlobFields() })).rejects.toThrow(
      'tx effects tree leaf',
    );
  });

  it('rejects a shortened path that presents an internal node as the root', async () => {
    const { hints } = await makeBlock(4, 0);
    expect(hints.siblingPath.length).toBe(2);
    await expect(verifyInBlock({ ...hints, siblingPath: hints.siblingPath.slice(0, -1) })).rejects.toThrow(
      'tx effects tree leaf',
    );
    await expect(
      verifyInBlock({ ...hints, siblingPath: hints.siblingPath.slice(1), leafIndex: hints.leafIndex >> 1n }),
    ).rejects.toThrow('tx effects tree leaf');
  });

  it('rejects a leaf index outside the path range', async () => {
    const { hints } = await makeBlock(4, 0);
    const outside = 1n << BigInt(hints.siblingPath.length);
    await expect(verifyInBlock({ ...hints, leafIndex: hints.leafIndex + outside })).rejects.toThrow('out of range');
    await expect(verifyInBlock({ ...hints, leafIndex: -1n })).rejects.toThrow('out of range');
  });

  it('rejects a mismatched leaf index for a valid path', async () => {
    const { hints } = await makeBlock(4, 0);
    await expect(verifyInBlock({ ...hints, leafIndex: hints.leafIndex ^ 1n })).rejects.toThrow('tx effects tree leaf');
  });

  it('does not deserialize legacy sponge-replay hints', async () => {
    const { hints } = await makeBlock(2, 1);
    const legacy = {
      ...hints,
      checkpointBlobFields: [Fr.ONE],
      previousBlockHeader: hints.txBlockHeader,
      txBlockStartOffset: 0,
      txIndexInBlock: 1,
    };
    const parsed = await TxEffectsHintsSchema.parseAsync(JSON.parse(jsonStringify(legacy)));
    expect(parsed).not.toHaveProperty('checkpointBlobFields');
    expect(parsed).not.toHaveProperty('previousBlockHeader');
    await expect(verifyAtAnchor(parsed)).resolves.toBeDefined();
  });
});
