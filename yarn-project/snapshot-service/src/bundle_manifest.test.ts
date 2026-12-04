import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { access, mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import { BUNDLE_FORMAT_VERSION, type BundleManifest, writeBundleManifest } from './bundle_manifest.js';
import type { PortalFreezeReader } from './portal_freeze.js';
import { testPortal } from './test/test_portal.js';
import { type TestSnapshot, makeTestSnapshot } from './test/test_snapshot.js';

const SERVICE = { commit: 'a'.repeat(40), imageId: `sha256:${'b'.repeat(64)}`, imageTag: 'snapshot-service:test' };

describe('writeBundleManifest', () => {
  let fixture: TestSnapshot;
  let outDir: string;

  beforeAll(async () => {
    fixture = await makeTestSnapshot({ checkpointCount: 3 });
    outDir = await mkdtemp(join(tmpdir(), 'snapshot-service-bundle-test-'));
  });

  afterAll(async () => {
    await fixture?.cleanup();
    await rm(outDir, { recursive: true, force: true });
  });

  function archiveAt(checkpoint: number): Fr {
    return fixture.checkpoints[checkpoint - 1].checkpoint.archive.root;
  }

  function write(out: string, portals: PortalFreezeReader[], l1ChainId = fixture.meta.nodeInfo.l1ChainId) {
    return writeBundleManifest({ dataDir: fixture.dataDir, out, l1ChainId, portals, service: SERVICE });
  }

  it('records the pin, the network, the service and each portal freeze read from L1', async () => {
    const portals = [
      testPortal({ checkpoint: 1, archive: archiveAt(1) }),
      testPortal({ checkpoint: 3, archive: archiveAt(3) }),
    ];
    const out = join(outDir, 'manifest.json');
    await write(out, portals);

    const manifest: BundleManifest = JSON.parse(await readFile(out, 'utf8'));
    expect(manifest).toEqual({
      bundleFormatVersion: BUNDLE_FORMAT_VERSION,
      l1ChainId: fixture.meta.nodeInfo.l1ChainId,
      rollupVersion: fixture.meta.nodeInfo.rollupVersion,
      rollupAddress: fixture.meta.nodeInfo.l1ContractAddresses.rollupAddress.toString(),
      aztecVersion: fixture.meta.aztecVersion,
      snapshotFormatVersion: fixture.meta.formatVersion,
      pinnedBlockNumber: Number(fixture.meta.pinnedBlockNumber),
      pinnedCheckpointNumber: Number(fixture.meta.pinnedCheckpointNumber),
      pinnedArchiveRoot: archiveAt(3).toString(),
      portals: [
        { address: portals[0].address.toString(), freezeCheckpointNumber: 1, freezeArchive: archiveAt(1).toString() },
        { address: portals[1].address.toString(), freezeCheckpointNumber: 3, freezeArchive: archiveAt(3).toString() },
      ],
      service: SERVICE,
    });
  });

  it('writes nothing when a portal does not match the snapshot', async () => {
    const forged = testPortal({ checkpoint: 2, archive: Fr.random() });
    const out = join(outDir, 'forged.json');
    await expect(write(out, [testPortal({ checkpoint: 1, archive: archiveAt(1) }), forged])).rejects.toThrow(
      `Portal ${forged.address} froze at checkpoint 2`,
    );
    await expect(access(out)).rejects.toThrow();
  });

  it('writes nothing when the L1 RPC is another chain', async () => {
    const out = join(outDir, 'other-chain.json');
    await expect(write(out, [testPortal({ checkpoint: 1, archive: archiveAt(1) })], 1)).rejects.toThrow(
      'L1 RPC reports chain id 1',
    );
    await expect(access(out)).rejects.toThrow();
  });

  it('refuses a bundle with no portal', async () => {
    await expect(write(join(outDir, 'none.json'), [])).rejects.toThrow('at least one portal');
  });
});
