import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { HttpRequestError } from 'viem';

import type { PortalFreezeReader } from './portal_freeze.js';
import { type TestSnapshot, makeTestSnapshot } from './test/test_snapshot.js';
import { verifySnapshot } from './verify.js';

const CHECKPOINT_COUNT = 3;

function portal(freeze: { checkpoint: number; archive: Fr } | 'unfrozen'): PortalFreezeReader {
  const frozen = freeze !== 'unfrozen';
  return {
    address: EthAddress.random(),
    isFrozen: () => Promise.resolve(frozen),
    getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(frozen ? freeze.checkpoint : 0)),
    getFreezeArchive: () => Promise.resolve(frozen ? freeze.archive : Fr.ZERO),
  };
}

describe('verify with portals', () => {
  let fixture: TestSnapshot;

  beforeAll(async () => {
    fixture = await makeTestSnapshot({ checkpointCount: CHECKPOINT_COUNT });
  });

  afterAll(async () => {
    await fixture?.cleanup();
  });

  function archiveAt(checkpoint: number): Fr {
    return fixture.checkpoints[checkpoint - 1].checkpoint.archive.root;
  }

  async function verifyAgainst(portals: PortalFreezeReader[]) {
    const logger = createLogger('snapshot-service:test');
    const errors = jest.spyOn(logger, 'error');
    const verified = await verifySnapshot({ dataDir: fixture.dataDir, portals, logger });
    return { verified, errors };
  }

  it('verifies a snapshot that holds each portal freeze, frozen at different checkpoints', async () => {
    const portals = [
      portal({ checkpoint: 1, archive: archiveAt(1) }),
      portal({ checkpoint: 3, archive: archiveAt(3) }),
    ];
    const { verified, errors } = await verifyAgainst(portals);
    expect(errors).not.toHaveBeenCalled();
    expect(verified).toBeDefined();
  });

  it('fails a portal whose freeze archive differs from the snapshot', async () => {
    const forged = portal({ checkpoint: 2, archive: Fr.random() });
    const { verified, errors } = await verifyAgainst([portal({ checkpoint: 1, archive: archiveAt(1) }), forged]);
    expect(verified).toBeUndefined();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`Portal ${forged.address} froze at checkpoint 2`));
  });

  it('fails a portal that froze after the pin', async () => {
    const late = portal({ checkpoint: CHECKPOINT_COUNT + 1, archive: Fr.random() });
    const { verified, errors } = await verifyAgainst([late]);
    expect(verified).toBeUndefined();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`Portal ${late.address} froze at checkpoint 4, after`));
  });

  it('fails a portal that is not frozen', async () => {
    const live = portal('unfrozen');
    const { verified, errors } = await verifyAgainst([live]);
    expect(verified).toBeUndefined();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(`Portal ${live.address} is not frozen`));
  });

  it('logs an L1 read failure with no key from the RPC URL', async () => {
    const unreachable = {
      ...portal('unfrozen'),
      isFrozen: () => Promise.reject(new HttpRequestError({ url: 'https://rpc.test/v3/rpc-secret', status: 429 })),
    };
    const { verified, errors } = await verifyAgainst([unreachable]);
    expect(verified).toBeUndefined();
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('https://rpc.test'));
    expect(errors).not.toHaveBeenCalledWith(expect.stringContaining('rpc-secret'));
  });
});
