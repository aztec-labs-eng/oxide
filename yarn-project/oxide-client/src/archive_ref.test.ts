import { Fr } from '@aztec-labs/aztec.js/fields';
import { BlockNumber, CheckpointNumber } from '@aztec-labs/foundation/branded-types';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { describe, expect, it, jest } from '@jest/globals';

import { resolveWithdrawalArchive } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';

describe('resolveWithdrawalArchive', () => {
  const freezeArchive = Fr.random();
  const provenArchive = Fr.random();
  const txHash = TxHash.random();

  function setup({ frozen, txBlock, provenBlock }: { frozen: boolean; txBlock: number; provenBlock: number }) {
    const getCheckpointsData = jest.fn((_query: unknown) => Promise.resolve([{ archive: { root: provenArchive } }]));
    const chain = {
      getTxReceipt: () => Promise.resolve({ blockNumber: BlockNumber(txBlock) }),
      getBlockData: () =>
        Promise.resolve({
          header: { getBlockNumber: () => BlockNumber(provenBlock) },
          checkpointNumber: CheckpointNumber(9),
        }),
      getCheckpointsData,
    } as unknown as ChainDataSource;
    const portal = { isFrozen: () => Promise.resolve(frozen), getFreezeArchive: () => Promise.resolve(freezeArchive) };
    return { chain, portal, getCheckpointsData };
  }

  it('anchors at the latest proven checkpoint on a live portal', async () => {
    const { chain, portal, getCheckpointsData } = setup({ frozen: false, txBlock: 5, provenBlock: 900 });
    await expect(resolveWithdrawalArchive(portal, chain, txHash)).resolves.toEqual(provenArchive);
    expect(getCheckpointsData).toHaveBeenCalledWith({ from: CheckpointNumber(9), limit: 1 });
  });

  it('anchors at the freeze archive on a frozen portal', async () => {
    const { chain, portal, getCheckpointsData } = setup({ frozen: true, txBlock: 5, provenBlock: 900 });
    await expect(resolveWithdrawalArchive(portal, chain, txHash)).resolves.toEqual(freezeArchive);
    expect(getCheckpointsData).not.toHaveBeenCalled();
  });

  it('refuses a tx whose block is not proven yet', async () => {
    const { chain, portal } = setup({ frozen: false, txBlock: 901, provenBlock: 900 });
    await expect(resolveWithdrawalArchive(portal, chain, txHash)).rejects.toThrow('is not proven yet');
  });
});
