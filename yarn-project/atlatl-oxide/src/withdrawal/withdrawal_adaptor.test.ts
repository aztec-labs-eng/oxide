import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec/constants';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { FrozenEvent } from '@oxide/l1-contracts/oxide_portal.js';
import { PermanentError } from '@oxide/oxide-client/errors.js';
import { computeSiloedWithdrawalTag } from '@oxide/oxide-client/published_withdrawal.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import { DiscoveredMessage, ObservedTx, PortalContext, TxRef } from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { beforeAll, describe, expect, it, jest } from '@jest/globals';

import { WithdrawalAdaptor } from './withdrawal_adaptor.js';

// The adaptor derives its siloed tag from `getL2Portal()`, so mock portals return this and logs carry the
// matching siloed tag as their first field.
let l2Portal: AztecAddress;
let siloedTag: Fr;
const operationExecutor = EthAddress.random();
const plainWithdrawalExecutor = EthAddress.random();

beforeAll(async () => {
  l2Portal = await AztecAddress.random();
  siloedTag = await computeSiloedWithdrawalTag(l2Portal);
});

const message = (): DiscoveredMessage => {
  const recipient = EthAddress.random();
  const relayerTip = 100n;
  return {
    content: Fr.random(),
    executor: plainWithdrawalExecutor,
    userPayloadHash: getUserPayloadHash(encodePlainWithdrawalPayload({ recipient, relayerTip })),
    recipient,
    relayerTip,
    proverTip: 10n,
    withdrawalIndex: 0,
    messageHash: Fr.random(),
    messageIndexInTx: 0,
  };
};

// A private log carrying the withdrawal publishing tag, laid out as `extractWithdrawalMessages` reads it:
// [siloedTag, executor, userPayloadHash, amount, proverTip, randomness, recipient, relayerTip, sLo, sHi, rLo, rHi].
const withdrawalLog = (amount: bigint, relayerTip: bigint, proverTip: bigint) => {
  const recipient = EthAddress.random();
  const userPayloadHash = getUserPayloadHash(encodePlainWithdrawalPayload({ recipient, relayerTip }));
  return {
    fields: [
      siloedTag,
      plainWithdrawalExecutor.toField(),
      userPayloadHash,
      new Fr(amount),
      new Fr(proverTip),
      Fr.random(),
      recipient.toField(),
      new Fr(relayerTip),
      Fr.ZERO,
      Fr.ZERO,
      Fr.ZERO,
      Fr.ZERO,
    ],
  };
};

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
      getFpcFundingCut: () => Promise.resolve(0n),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any,
    {} as any,
    {} as any,
    operationExecutor,
    plainWithdrawalExecutor,
    EthAddress.ZERO,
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
});

describe('WithdrawalAdaptor.buildPortalCalldata operation routing', () => {
  it('routes a pre-freeze withdrawal to the withdraw path, deferring until the archive reference block exists', async () => {
    const portal = {
      isFrozen: () => Promise.resolve(false),
      getFpcFundingCut: () => Promise.resolve(0n),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const archiveRoot = Fr.random();
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(archiveRoot)) } as any;
    // The withdraw path resolves the tx's checkpoint archive; report no block for it yet so it defers with 'retry'.
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await WithdrawalAdaptor.create(
      node,
      portal,
      rollup,
      {} as any,
      operationExecutor,
      plainWithdrawalExecutor,
      EthAddress.ZERO,
    );

    const result = await adaptor.buildPortalCalldata(txRef(1, 3), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(3));
    expect(node.getBlockData).toHaveBeenCalledWith({ archive: archiveRoot });
  });

  it('anchors an in-boundary freeze-epoch withdrawal on the burn checkpoint, deferring until its block exists', async () => {
    const burnArchive = Fr.random();
    const portal = {
      isFrozen: () => Promise.resolve(true),
      getFpcFundingCut: () => Promise.resolve(0n),
      getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
      getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    // Resolves the burn checkpoint's archive; report no block for it yet so it defers with 'retry'.
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(burnArchive)) } as any;
    const adaptor = await WithdrawalAdaptor.create(
      node,
      portal,
      rollup,
      {} as any,
      operationExecutor,
      plainWithdrawalExecutor,
      EthAddress.ZERO,
    );

    // Freeze epoch (2), checkpoint 3 at or before the freeze checkpoint (5): within the boundary.
    const result = await adaptor.buildPortalCalldata(txRef(2, 3), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(3));
    expect(node.getBlockData).toHaveBeenCalledWith({ archive: burnArchive });
  });

  it('cuts off a withdrawal past the freeze boundary, re-derived on each call', async () => {
    // The processor discovers the withdrawal while the portal is live and builds it as an ordinary withdraw. When
    // its settlement reverts on the now-frozen portal the job is rebuilt, and this second `buildPortalCalldata` must
    // re-check the freeze boundary and drop the burn now past it.
    let onFrozen: ((event: FrozenEvent) => unknown) | undefined;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      getFpcFundingCut: () => Promise.resolve(0n),
      listenToFrozen: (cb: (event: FrozenEvent) => unknown) => {
        onFrozen = cb;
        return () => {};
      },
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const ordinaryArchive = Fr.random();
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(ordinaryArchive)) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await WithdrawalAdaptor.create(
      node,
      portal,
      rollup,
      {} as any,
      operationExecutor,
      plainWithdrawalExecutor,
      EthAddress.ZERO,
    );

    const tx = txRef(2, 5);

    const live = await adaptor.buildPortalCalldata(tx, message(), await makePortalContext());
    expect(live.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(5));
    expect(node.getBlockData).toHaveBeenLastCalledWith({ archive: ordinaryArchive });

    // Portal freezes mid-flight in the burn's epoch but at an earlier checkpoint, cutting the burn off.
    expect(onFrozen).toBeDefined();
    onFrozen!({
      checkpointNumber: CheckpointNumber(4),
      epochNumber: EpochNumber(2),
      archive: Fr.random(),
      freezeCheckpointCount: 4n,
    });
    rollup.archiveAt.mockClear();

    const cutOff = await adaptor.buildPortalCalldata(tx, message(), await makePortalContext());
    expect(cutOff.status).toBe('error');
    expect(rollup.archiveAt).not.toHaveBeenCalled();
  });

  it('catches a freeze that lands during startup, between subscribing and the isFrozen read', async () => {
    let onFrozen: ((event: FrozenEvent) => unknown) | undefined;
    const portal = {
      listenToFrozen: (cb: (event: FrozenEvent) => unknown) => {
        onFrozen = cb;
        return () => {};
      },
      // The Frozen event fires while `isFrozen()` is being awaited; the listener attached first must capture it,
      // even though this read still returns false. (With the old subscribe-after-read order, `onFrozen` would be
      // undefined here and the freeze would be missed.)
      isFrozen: () => {
        onFrozen!({
          checkpointNumber: CheckpointNumber(5),
          epochNumber: EpochNumber(2),
          archive: Fr.random(),
          freezeCheckpointCount: 5n,
        });
        return Promise.resolve(false);
      },
      getFpcFundingCut: () => Promise.resolve(0n),
      getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
      getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await WithdrawalAdaptor.create(
      node,
      portal,
      rollup,
      {} as any,
      operationExecutor,
      plainWithdrawalExecutor,
      EthAddress.ZERO,
    );

    // A burn past the freeze boundary is cut off, proving the freeze registered despite `isFrozen()` returning false.
    const result = await adaptor.buildPortalCalldata(txRef(2, 6), message(), await makePortalContext());
    expect(result.status).toBe('error');
    expect(rollup.archiveAt).not.toHaveBeenCalled();
  });
});

describe('WithdrawalAdaptor.buildPortalCalldata semantic validation', () => {
  it('parks an unknown executor', async () => {
    const adaptor = await liveAdaptor();
    const result = await adaptor.buildPortalCalldata(
      txRef(1, 3),
      { ...message(), executor: EthAddress.random() },
      await makePortalContext(),
    );

    expect(result).toMatchObject({ status: 'park', reason: expect.stringMatching(/Unknown withdrawal executor/) });
  });

  it('parks a zero recipient before TEE signing', async () => {
    const portal = {
      isFrozen: () => Promise.resolve(false),
      getFpcFundingCut: () => Promise.resolve(0n),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const adaptor = await WithdrawalAdaptor.create(
      {} as any,
      portal,
      {} as any,
      {} as any,
      operationExecutor,
      plainWithdrawalExecutor,
      EthAddress.ZERO,
    );
    const zeroRecipient = {
      ...message(),
      recipient: EthAddress.ZERO,
      userPayloadHash: getUserPayloadHash(
        encodePlainWithdrawalPayload({ recipient: EthAddress.random(), relayerTip: 100n }),
      ),
    };

    const result = await adaptor.buildPortalCalldata(txRef(1, 3), zeroRecipient, await makePortalContext());

    expect(result).toMatchObject({ status: 'park', reason: 'Withdrawal recipient is zero' });
  });

  it('parks a user payload hash that does not match published metadata', async () => {
    const adaptor = await liveAdaptor();
    const result = await adaptor.buildPortalCalldata(
      txRef(1, 3),
      { ...message(), userPayloadHash: Fr.random() },
      await makePortalContext(),
    );

    expect(result).toMatchObject({
      status: 'park',
      reason: 'Withdrawal user payload hash does not match published metadata',
    });
  });

  it('parks a relayer tip above the current executor amount before TEE signing', async () => {
    const log = withdrawalLog(100n, 66n, 10n);
    const tx = txRef(1, 3);
    const portal = {
      isFrozen: () => Promise.resolve(false),
      getFpcFundingCut: () => Promise.resolve(25n),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const node = {
      getBlockData: jest.fn(() => Promise.resolve({})),
      getTxEffect: jest.fn(() => Promise.resolve({ data: observedTx([log]).txEffect })),
    } as any;
    const adaptor = await WithdrawalAdaptor.create(
      node,
      portal,
      { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any,
      {} as any,
      operationExecutor,
      plainWithdrawalExecutor,
      EthAddress.ZERO,
    );
    const discovered = adaptor.decodeMessages(observedTx([log]))[0];

    const result = await adaptor.buildPortalCalldata(
      tx,
      { ...discovered, messageHash: Fr.random(), messageIndexInTx: 0 },
      await makePortalContext(),
    );

    expect(result).toMatchObject({ status: 'park', reason: expect.stringMatching(/exceeds executor amount/) });
  });
});

describe('WithdrawalAdaptor.decodeMessages', () => {
  it('decodes a well-formed withdrawal log', async () => {
    const adaptor = await liveAdaptor();
    const decoded = adaptor.decodeMessages(observedTx([withdrawalLog(1000n, 100n, 10n)]));
    expect(decoded).toHaveLength(1);
    expect(decoded[0].withdrawalIndex).toBe(0);
  });

  it('throws when the prover tip exceeds the amount', async () => {
    const adaptor = await liveAdaptor();
    // amount - proverTip underflows, so policy encoding throws mid-map.
    expect(() => adaptor.decodeMessages(observedTx([withdrawalLog(1n, 0n, 10n)]))).toThrow();
  });

  it('throws a PermanentError when more tagged logs than a tx can carry L2-to-L1 messages', async () => {
    const adaptor = await liveAdaptor();
    const logs = Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX + 1 }, () => withdrawalLog(1000n, 100n, 10n));
    expect(() => adaptor.decodeMessages(observedTx(logs))).toThrow(PermanentError);
  });
});

describe('WithdrawalAdaptor.buildPortalCalldata error classification', () => {
  const buildWith = async (getTxEffect: () => unknown) => {
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = {
      getBlockData: jest.fn(() => Promise.resolve({})),
      getTxEffect,
    } as any;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      getFpcFundingCut: () => Promise.resolve(0n),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const adaptor = await WithdrawalAdaptor.create(
      node,
      portal,
      rollup,
      {} as any,
      operationExecutor,
      plainWithdrawalExecutor,
      EthAddress.ZERO,
    );
    return adaptor.buildPortalCalldata(txRef(1, 3), message(), await makePortalContext());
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
