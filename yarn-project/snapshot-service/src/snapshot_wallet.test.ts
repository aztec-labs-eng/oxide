import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { getPXEConfig } from '@aztec-labs/pxe/config';
import { createPXE } from '@aztec-labs/pxe/server';
import { computePublicDataTreeLeafSlot } from '@aztec-labs/stdlib/hash';

import { expect, it } from '@jest/globals';

import { SnapshotReader } from './snapshot_reader.js';
import { startSnapshotServer } from './snapshot_server.js';
import { createSnapshotClient } from './snapshot_service.js';
import { makeTestSnapshot } from './test/test_snapshot.js';

it('boots and synchronizes a fresh PXE through the snapshot RPC', async () => {
  const fixture = await makeTestSnapshot({ checkpointCount: 2 });
  const reader = await SnapshotReader.open({ dataDir: fixture.dataDir });
  const server = await startSnapshotServer(reader);
  let pxe: Awaited<ReturnType<typeof createPXE>> | undefined;
  try {
    const node = createSnapshotClient(server.url);
    pxe = await createPXE(node as AztecNode, {
      ...getPXEConfig(),
      dataDirectory: undefined,
      proverEnabled: false,
      autoSync: false,
    });
    await pxe.sync();
    expect((await pxe.getSyncedBlockHeader()).getBlockNumber()).toEqual(fixture.meta.pinnedBlockNumber);
  } finally {
    await pxe?.stop();
    await server.stop();
    await reader.close();
    await fixture.cleanup();
  }
}, 60_000);

it('reads populated storage and nullifiers at the requested block', async () => {
  const contract = await AztecAddress.random();
  const slot = new Fr(17);
  const value = new Fr(81);
  const nullifier = new Fr(1_337);
  const fixture = await makeTestSnapshot({
    checkpointCount: 2,
    genesis: {
      publicData: [{ slot: await computePublicDataTreeLeafSlot(contract, slot), value }],
      nullifiers: [nullifier],
      timestamp: 0n,
    },
  });
  const reader = await SnapshotReader.open({ dataDir: fixture.dataDir });
  const server = await startSnapshotServer(reader);
  try {
    const node = createSnapshotClient(server.url);
    expect(await node.getPublicStorageAt(BlockNumber.ZERO, contract, slot)).toEqual(value);
    expect(await node.getPublicStorageAt('latest', contract, new Fr(18))).toEqual(Fr.ZERO);
    expect(await node.getNullifierMembershipWitness('latest', nullifier)).toBeDefined();
    expect(await node.getNullifierMembershipWitness('latest', new Fr(1_338))).toBeUndefined();
    await expect(node.getPublicStorageAt(BlockNumber(3), contract, slot)).rejects.toThrow('pinned block');
  } finally {
    await server.stop();
    await reader.close();
    await fixture.cleanup();
  }
});
