import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { FrozenEvent } from '@oxide/l1-contracts/oxide_portal.js';
import { WITHDRAW_SELECTOR } from '@oxide/oxide-client/selectors.js';

import { DecodedMessage, PortalContext, TxRef } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { describe, expect, it, jest } from '@jest/globals';

import { WithdrawalAdaptor } from './adaptor.js';

const message = (): DecodedMessage => ({
  content: Fr.random(),
  operationSelector: WITHDRAW_SELECTOR,
  l1Recipient: EthAddress.random(),
  processorTip: 100n,
  proverTip: 10n,
  policyData: '0x',
  withdrawalIndex: 0,
});

const txRef = (epoch: number, checkpoint: number): TxRef => ({
  epochNumber: EpochNumber(epoch),
  checkpointNumber: CheckpointNumber(checkpoint),
  blockNumber: BlockNumber(10),
  txHash: TxHash.random(),
});

const makePortalContext = async (): Promise<PortalContext> => ({
  l1Portal: EthAddress.random(),
  l2Portal: await AztecAddress.random(),
  token: EthAddress.random(),
  subsidyManager: EthAddress.random(),
});

describe('WithdrawalAdaptor.buildProcessData operation routing', () => {
  it('routes a pre-freeze withdrawal to the withdraw path, deferring until the archive reference block exists', async () => {
    const portal = { isFrozen: () => Promise.resolve(false), listenToFrozen: () => () => {} } as any;
    const archiveRoot = Fr.random();
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(archiveRoot)) } as any;
    // The withdraw path resolves the tx's checkpoint archive; report no block for it yet so it defers with 'retry'.
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, rollup, {} as any);

    const result = await adaptor.buildProcessData(txRef(1, 3), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(3));
    expect(node.getBlockData).toHaveBeenCalledWith({ archive: archiveRoot });
  });

  it('anchors an in-boundary freeze-epoch withdrawal on the burn checkpoint, deferring until its block exists', async () => {
    const burnArchive = Fr.random();
    const portal = {
      isFrozen: () => Promise.resolve(true),
      getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
      getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
    } as any;
    // Resolves the burn checkpoint's archive; report no block for it yet so it defers with 'retry'.
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(burnArchive)) } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, rollup, {} as any);

    // Freeze epoch (2), checkpoint 3 at or before the freeze checkpoint (5): within the boundary.
    const result = await adaptor.buildProcessData(txRef(2, 3), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(3));
    expect(node.getBlockData).toHaveBeenCalledWith({ archive: burnArchive });
  });

  it('cuts off a withdrawal past the freeze boundary, re-derived on each call', async () => {
    // The processor discovers the withdrawal while the portal is live and builds it as an ordinary withdraw. When
    // its settlement reverts on the now-frozen portal the job is rebuilt, and this second `buildProcessData` must
    // re-check the freeze boundary and drop the burn now past it.
    let onFrozen: ((event: FrozenEvent) => unknown) | undefined;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: (cb: (event: FrozenEvent) => unknown) => {
        onFrozen = cb;
        return () => {};
      },
    } as any;
    const ordinaryArchive = Fr.random();
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(ordinaryArchive)) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, rollup, {} as any);

    const tx = txRef(2, 5);

    const live = await adaptor.buildProcessData(tx, message(), await makePortalContext());
    expect(live.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(5));
    expect(node.getBlockData).toHaveBeenLastCalledWith({ archive: ordinaryArchive });

    // Portal freezes mid-flight in the burn's epoch but at an earlier checkpoint, cutting the burn off.
    expect(onFrozen).toBeDefined();
    onFrozen!({ checkpointNumber: CheckpointNumber(4), epochNumber: EpochNumber(2), archive: Fr.random() });
    rollup.archiveAt.mockClear();

    const cutOff = await adaptor.buildProcessData(tx, message(), await makePortalContext());
    expect(cutOff.status).toBe('error');
    expect(rollup.archiveAt).not.toHaveBeenCalled();
  });
});
