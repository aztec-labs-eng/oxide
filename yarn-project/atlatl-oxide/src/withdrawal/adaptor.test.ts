import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec/constants';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { FrozenEvent } from '@oxide/l1-contracts/oxide_portal.js';
import { PermanentError } from '@oxide/oxide-client/errors.js';
import { computeSiloedWithdrawalTag } from '@oxide/oxide-client/published_withdrawal.js';
import { WITHDRAW_SELECTOR } from '@oxide/oxide-client/selectors.js';

import { DiscoveredMessage, ObservedTx, PortalContext, TxRef } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { beforeAll, describe, expect, it, jest } from '@jest/globals';

import { WithdrawalAdaptor } from './adaptor.js';

// The adaptor derives its siloed tag from `getL2Portal()`, so mock portals return this and logs carry the
// matching siloed tag as their first field.
let l2Portal: AztecAddress;
let siloedTag: Fr;

beforeAll(async () => {
  l2Portal = await AztecAddress.random();
  siloedTag = await computeSiloedWithdrawalTag(l2Portal);
});

const message = (): DiscoveredMessage => ({
  content: Fr.random(),
  operationSelector: WITHDRAW_SELECTOR,
  l1Recipient: EthAddress.random(),
  processorTip: 100n,
  proverTip: 10n,
  policyData: '0x',
  withdrawalIndex: 0,
  messageHash: Fr.random(),
  messageIndexInTx: 0,
});

// A private log carrying the withdrawal publishing tag, laid out as `extractWithdrawalMessages` reads it:
// [siloedTag, l1Recipient, amount, processorTip, proverTip, randomness, sLo, sHi, rLo, rHi].
const withdrawalLog = (amount: bigint, processorTip: bigint, proverTip: bigint) => ({
  fields: [
    siloedTag,
    EthAddress.random().toField(),
    new Fr(amount),
    new Fr(processorTip),
    new Fr(proverTip),
    Fr.random(),
    Fr.ZERO,
    Fr.ZERO,
    Fr.ZERO,
    Fr.ZERO,
  ],
});

const observedTx = (logs: Array<ReturnType<typeof withdrawalLog>>): ObservedTx =>
  ({
    epochNumber: EpochNumber(1),
    checkpointNumber: CheckpointNumber(3),
    blockNumber: BlockNumber(10),
    txHash: TxHash.random(),
    txEffect: { privateLogs: logs, txHash: TxHash.random() },
  }) as any;

const liveAdaptor = () =>
  WithdrawalAdaptor.create(
    {} as any,
    {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any,
    {} as any,
    {} as any,
  );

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
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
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

  it('routes a freeze-epoch withdrawal to the refund path, deferring until the freeze archive block exists', async () => {
    const freezeArchive = Fr.random();
    const portal = {
      isFrozen: () => Promise.resolve(true),
      getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
      getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
      getFreezeArchive: () => Promise.resolve(freezeArchive),
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    // The refund rebuild first resolves the freeze archive block; return none so it defers with 'retry'.
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const rollup = { archiveAt: jest.fn() } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, rollup, {} as any);

    const result = await adaptor.buildProcessData(txRef(2, 5), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(node.getBlockData).toHaveBeenCalledWith({ archive: freezeArchive });
    // The refund path anchors on the freeze archive from the portal, never the tx's own checkpoint archive.
    expect(rollup.archiveAt).not.toHaveBeenCalled();
  });

  it('re-derives the operation on each call: a live withdrawal is rebuilt onto the refund path after the freeze', async () => {
    // The processor discovers the withdrawal while the portal is live and builds it as an ordinary withdraw. When
    // its settlement reverts on the now-frozen portal the job is rebuilt, and this second `buildProcessData` must
    // re-derive the operation from the freeze snapshot and route the same tx to the refund path.
    let onFrozen: ((event: FrozenEvent) => unknown) | undefined;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: (cb: (event: FrozenEvent) => unknown) => {
        onFrozen = cb;
        return () => {};
      },
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const ordinaryArchive = Fr.random();
    const freezeArchive = Fr.random();
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(ordinaryArchive)) } as any;
    // Both paths defer at the archive-block lookup, so neither reaches the request builder; the routing is
    // observable from which archive root each attempt resolves.
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, rollup, {} as any);

    const tx = txRef(2, 5);

    const live = await adaptor.buildProcessData(tx, message(), await makePortalContext());
    expect(live.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(5));
    expect(node.getBlockData).toHaveBeenLastCalledWith({ archive: ordinaryArchive });

    // Portal freezes mid-flight, in the burn's epoch and at/after its checkpoint.
    expect(onFrozen).toBeDefined();
    onFrozen!({ checkpointNumber: CheckpointNumber(5), epochNumber: EpochNumber(2), archive: freezeArchive });
    rollup.archiveAt.mockClear();

    const frozen = await adaptor.buildProcessData(tx, message(), await makePortalContext());
    expect(frozen.status).toBe('retry');
    expect(rollup.archiveAt).not.toHaveBeenCalled();
    expect(node.getBlockData).toHaveBeenLastCalledWith({ archive: freezeArchive });
  });
});

describe('WithdrawalAdaptor.decodeMessages', () => {
  it('decodes a well-formed withdrawal log', async () => {
    const adaptor = await liveAdaptor();
    const decoded = await adaptor.decodeMessages(observedTx([withdrawalLog(1000n, 100n, 10n)]));
    expect(decoded).toHaveLength(1);
    expect(decoded[0].withdrawalIndex).toBe(0);
  });

  it('throws when tips exceed the amount', async () => {
    const adaptor = await liveAdaptor();
    // amount - processorTip - proverTip underflows, so policy encoding throws mid-map.
    await expect(adaptor.decodeMessages(observedTx([withdrawalLog(1n, 100n, 10n)]))).rejects.toThrow();
  });

  it('throws a PermanentError when more tagged logs than a tx can carry L2-to-L1 messages', async () => {
    const adaptor = await liveAdaptor();
    const logs = Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX + 1 }, () => withdrawalLog(1000n, 100n, 10n));
    await expect(adaptor.decodeMessages(observedTx(logs))).rejects.toThrow(PermanentError);
  });
});

describe('WithdrawalAdaptor.buildProcessData error classification', () => {
  const buildWith = async (getTxEffect: () => unknown) => {
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = {
      getBlockData: jest.fn(() => Promise.resolve({})),
      getTxEffect,
    } as any;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const adaptor = await WithdrawalAdaptor.create(node, portal, rollup, {} as any);
    return adaptor.buildProcessData(txRef(1, 3), message(), await makePortalContext());
  };

  it('maps a PermanentError to error', async () => {
    const result = await buildWith(() => {
      throw new PermanentError('enclave refused to sign');
    });
    expect(result).toMatchObject({ status: 'error', reason: 'enclave refused to sign' });
  });

  it('maps an unexpected error to retry', async () => {
    const result = await buildWith(() => {
      throw new Error('node unreachable');
    });
    expect(result).toMatchObject({ status: 'retry', reason: 'node unreachable' });
  });
});
