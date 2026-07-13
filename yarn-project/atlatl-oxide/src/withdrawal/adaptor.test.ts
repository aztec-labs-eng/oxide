import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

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
  it('routes a pre-freeze withdrawal to the withdraw path, deferring until the archive reference exists', async () => {
    const portal = { isFrozen: () => Promise.resolve(false), listenToFrozen: () => () => {} } as any;
    // The archive reference needs a block beyond the withdrawal's; report the tip at the same block so it defers.
    const node = { getBlockNumber: jest.fn(() => Promise.resolve(BlockNumber(10))) } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, {} as any, {} as any);

    const result = await adaptor.buildProcessData(txRef(1, 3), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(node.getBlockNumber).toHaveBeenCalledTimes(1);
  });

  it('routes a freeze-epoch withdrawal to the refund path, deferring until the freeze archive block exists', async () => {
    const portal = {
      isFrozen: () => Promise.resolve(true),
      getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
      getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
      getFreezeArchive: () => Promise.resolve(Fr.random()),
    } as any;
    // The refund rebuild first resolves the freeze archive block; return none so it defers with 'retry'.
    const node = { getBlockByArchive: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, {} as any, {} as any);

    const result = await adaptor.buildProcessData(txRef(2, 5), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(node.getBlockByArchive).toHaveBeenCalledTimes(1);
  });
});
