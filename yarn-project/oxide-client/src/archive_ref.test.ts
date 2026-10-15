import { Fr } from '@aztec-labs/aztec.js/fields';
import { BlockNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { describe, expect, it, jest } from '@jest/globals';

import { resolveWithdrawalArchive } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';

describe('resolveWithdrawalArchive', () => {
  const checkpointArchive = Fr.random();
  const freezeArchive = Fr.random();
  const txHash = TxHash.random();

  function setup(frozen: boolean) {
    const getTxReceipt = jest.fn(() => Promise.resolve({ slotNumber: SlotNumber(7), blockNumber: BlockNumber(5) }));
    const chain = {
      getTxReceipt,
      getCheckpointsData: () =>
        Promise.resolve([{ startBlock: BlockNumber(4), blockCount: 2, archive: { root: checkpointArchive } }]),
    } as unknown as ChainDataSource;
    const portal = { isFrozen: () => Promise.resolve(frozen), getFreezeArchive: () => Promise.resolve(freezeArchive) };
    return { chain, portal, getTxReceipt };
  }

  it('anchors at the checkpoint archive of the initiation tx on a live portal', async () => {
    const { chain, portal } = setup(false);
    await expect(resolveWithdrawalArchive(portal, chain, txHash)).resolves.toEqual(checkpointArchive);
  });

  it('anchors at the freeze archive on a frozen portal and reads no checkpoint', async () => {
    const { chain, portal, getTxReceipt } = setup(true);
    await expect(resolveWithdrawalArchive(portal, chain, txHash)).resolves.toEqual(freezeArchive);
    expect(getTxReceipt).not.toHaveBeenCalled();
  });
});
