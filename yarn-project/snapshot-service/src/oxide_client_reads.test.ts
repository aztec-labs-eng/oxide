// The oxide-client flows that read a checkpoint or frozen archive, run offline against a snapshot. The snapshot is
// pinned at its tip, so there is no block after the frozen tip, as on a chain that stopped at the freeze.
import { BlockNumber } from '@aztec-labs/foundation/branded-types';

import { markConstrained } from '@oxide/enclave-lib/constrained.js';
import { verifyArchiveMembership, verifyTxEffectsTreeMembership } from '@oxide/enclave-lib/membership.js';
import { computeTxEffectLeafFromHint } from '@oxide/enclave-lib/tx_effect_hint.js';
import { resolveArchive } from '@oxide/oxide-client/archive_ref.js';
import { memoizeNodeReads } from '@oxide/oxide-client/node_read_memo.js';
import { produceArchivedTxEffectsHints } from '@oxide/oxide-client/produce_tx_effects_hints.js';
import { toTxEffectHintData } from '@oxide/oxide-lib/tx_effect_to_hint.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { SnapshotReader } from './snapshot_reader.js';
import { type TestSnapshot, makeTestSnapshot } from './test/test_snapshot.js';

const CHECKPOINT_COUNT = 3;

describe('oxide-client archive reads against a snapshot', () => {
  let fixture: TestSnapshot;
  let snapshot: SnapshotReader;

  beforeAll(async () => {
    fixture = await makeTestSnapshot({ checkpointCount: CHECKPOINT_COUNT, txsPerBlock: 2 });
    snapshot = await SnapshotReader.open({ dataDir: fixture.dataDir });
  });

  afterAll(async () => {
    await snapshot?.close();
    await fixture?.cleanup();
  });

  it('resolves the frozen archive to the frozen tip header', async () => {
    const tip = fixture.blocks[CHECKPOINT_COUNT - 1];
    const archive = await resolveArchive(snapshot, tip.archive.root);
    expect(archive.root).toEqual(tip.archive.root);
    expect(archive.checkpointNumber).toEqual(tip.checkpointNumber);
    expect(await archive.checkpointEndBlockHeader.hash()).toEqual(await tip.hash());
    expect(await snapshot.getBlockData(BlockNumber(CHECKPOINT_COUNT + 1))).toBeUndefined();
  });

  it('builds the archived tx-effects hints of a tx in the frozen tip block', async () => {
    const tip = fixture.blocks[CHECKPOINT_COUNT - 1];
    const archive = await resolveArchive(snapshot, tip.archive.root);
    const root = markConstrained(tip.archive.root, 'test');

    const hints = await produceArchivedTxEffectsHints(
      memoizeNodeReads(snapshot),
      tip.body.txEffects[1].txHash,
      archive,
    );

    await verifyArchiveMembership(await tip.hash(), hints.archiveMembershipWitness, root);
    expect(hints.txEffectsHints.txBlockHeader).toEqual(tip.header);
    expect(hints.txEffectsHints.txEffect).toEqual(await toTxEffectHintData(tip.body.txEffects[1]));
    const leaf = await computeTxEffectLeafFromHint(hints.txEffectsHints.txEffect);
    await verifyTxEffectsTreeMembership(
      leaf,
      hints.txEffectsHints.leafIndex,
      hints.txEffectsHints.siblingPath,
      markConstrained(tip.header.txEffectsTreeRoot, 'test'),
    );
  });

  it('builds the archived tx-effects hints of a tx in an earlier checkpoint', async () => {
    const tip = fixture.blocks[CHECKPOINT_COUNT - 1];
    const target = fixture.blocks[1];
    const archive = await resolveArchive(snapshot, tip.archive.root);

    const hints = await produceArchivedTxEffectsHints(snapshot, target.body.txEffects[0].txHash, archive);

    await verifyArchiveMembership(
      await target.hash(),
      hints.archiveMembershipWitness,
      markConstrained(tip.archive.root, 'test'),
    );
  });

  it('refuses a tx that is not in the selected archive', async () => {
    const earlier = fixture.blocks[0];
    const later = fixture.blocks[CHECKPOINT_COUNT - 1];
    const archive = await resolveArchive(snapshot, earlier.archive.root);
    await expect(produceArchivedTxEffectsHints(snapshot, later.body.txEffects[0].txHash, archive)).rejects.toThrow(
      'is not in the archive',
    );
  });
});
