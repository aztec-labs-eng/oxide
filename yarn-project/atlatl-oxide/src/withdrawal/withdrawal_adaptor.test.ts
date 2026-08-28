import { MAX_L2_TO_L1_MSGS_PER_TX } from '@aztec/constants';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { FrozenEvent } from '@oxide/l1-contracts/oxide_portal.js';
import { PermanentError } from '@oxide/oxide-client/errors.js';
import { computeSiloedWithdrawalTag } from '@oxide/oxide-client/published_withdrawal.js';
import { decodePlainRelayerPayload, encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import {
  DiscoveredMessage,
  ObservedTx,
  TxRef,
  WithdrawalPortalContext,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

const buildWithdrawalPortalCalldata = jest.fn();

jest.unstable_mockModule('@oxide/oxide-client/atlatl/process_withdrawal_request.js', () => ({
  buildWithdrawalPortalCalldata,
}));

const { WithdrawalAdaptor } = await import('./withdrawal_adaptor.js');

// The adaptor derives its siloed tag from `getL2Portal()`, so mock portals return this and logs carry the
// matching siloed tag as their first field.
let l2Portal: AztecAddress;
let siloedTag: Fr;
let plainWithdrawalExecutor: EthAddress;
let operationExecutor: EthAddress;
let plainWithdrawalSubsidyManager: EthAddress;

beforeAll(async () => {
  l2Portal = await AztecAddress.random();
  siloedTag = await computeSiloedWithdrawalTag(l2Portal);
  plainWithdrawalExecutor = EthAddress.random();
  operationExecutor = EthAddress.random();
  plainWithdrawalSubsidyManager = EthAddress.ZERO;
});

beforeEach(() => {
  buildWithdrawalPortalCalldata.mockReset();
  plainWithdrawalSubsidyManager = EthAddress.ZERO;
});

const message = ({
  content = Fr.random(),
  executor = plainWithdrawalExecutor,
  userPayloadHash = Fr.random(),
}: Partial<Pick<DiscoveredMessage, 'content' | 'executor' | 'userPayloadHash'>> = {}): DiscoveredMessage => ({
  content,
  executor,
  userPayloadHash,
  proverTip: 10n,
  withdrawalIndex: 0,
  messageHash: Fr.random(),
  messageIndexInTx: 0,
});

// A private log carries the withdrawal publishing tag in this order:
// [siloedTag, executor, userPayloadHash, amount, proverTip, randomness, sLo, sHi, rLo, rHi].
const withdrawalLog = (
  amount: bigint,
  proverTip: bigint,
  executor = plainWithdrawalExecutor,
  userPayloadHash = Fr.random(),
) => ({
  fields: [
    siloedTag,
    executor.toField(),
    userPayloadHash,
    new Fr(amount),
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

const createAdaptor = (
  node: any,
  portal: any,
  rollup: any,
  resolvePayload: (contentHash: Fr, payloadHash: Fr) => Promise<Buffer | undefined> = () => Promise.resolve(undefined),
) =>
  WithdrawalAdaptor.create(
    node,
    portal,
    rollup,
    {} as any,
    plainWithdrawalExecutor.toString(),
    operationExecutor.toString(),
    plainWithdrawalSubsidyManager,
    resolvePayload,
  );

const liveAdaptor = () =>
  createAdaptor(
    {} as any,
    {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any,
    {} as any,
  );

const txRef = (epoch: number, checkpoint: number): TxRef => ({
  epochNumber: EpochNumber(epoch),
  checkpointNumber: CheckpointNumber(checkpoint),
  blockNumber: BlockNumber(10),
  txHash: TxHash.random(),
});

const makePortalContext = async (): Promise<WithdrawalPortalContext> => ({
  l1Portal: EthAddress.random(),
  l2Portal: await AztecAddress.random(),
  token: EthAddress.random(),
});

describe('WithdrawalAdaptor.buildPortalCalldata operation routing', () => {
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
    const adaptor = await createAdaptor(node, portal, rollup);

    const result = await adaptor.buildPortalCalldata(txRef(1, 3), message(), await makePortalContext());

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
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    // Resolves the burn checkpoint's archive; report no block for it yet so it defers with 'retry'.
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(burnArchive)) } as any;
    const adaptor = await createAdaptor(node, portal, rollup);

    // Freeze epoch (2), checkpoint 3 at or before the freeze checkpoint (5): within the boundary.
    const result = await adaptor.buildPortalCalldata(txRef(2, 3), message(), await makePortalContext());

    expect(result.status).toBe('retry');
    expect(rollup.archiveAt).toHaveBeenCalledWith(CheckpointNumber(3));
    expect(node.getBlockData).toHaveBeenCalledWith({ archive: burnArchive });
  });

  it('cuts off a withdrawal past the freeze boundary, re-derived on each call', async () => {
    // The processor discovers the withdrawal while the portal is live and builds it as an ordinary withdraw. When
    // its settlement reverts on the frozen portal. The job is rebuilt. This second `buildPortalCalldata` must
    // re-check the freeze boundary and drop the burn now past it.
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
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(ordinaryArchive)) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await createAdaptor(node, portal, rollup);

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
      getFreezeCheckpointNumber: () => Promise.resolve(CheckpointNumber(5)),
      getFreezeEpochNumber: () => Promise.resolve(EpochNumber(2)),
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve(undefined)) } as any;
    const adaptor = await createAdaptor(node, portal, rollup);

    // A burn past the freeze boundary is cut off, proving the freeze registered despite `isFrozen()` returning false.
    const result = await adaptor.buildPortalCalldata(txRef(2, 6), message(), await makePortalContext());
    expect(result.status).toBe('error');
    expect(rollup.archiveAt).not.toHaveBeenCalled();
  });
});

describe('WithdrawalAdaptor.decodeMessages', () => {
  it('decodes a well-formed withdrawal log', async () => {
    const adaptor = await liveAdaptor();
    const decoded = adaptor.decodeMessages(observedTx([withdrawalLog(1000n, 10n)]));
    expect(decoded).toHaveLength(1);
    expect(decoded[0].withdrawalIndex).toBe(0);
  });

  it('throws when tips exceed the amount', async () => {
    const adaptor = await liveAdaptor();
    expect(() => adaptor.decodeMessages(observedTx([withdrawalLog(1n, 10n)]))).toThrow(PermanentError);
  });

  it('throws a PermanentError when more tagged logs than a tx can carry L2-to-L1 messages', async () => {
    const adaptor = await liveAdaptor();
    const logs = Array.from({ length: MAX_L2_TO_L1_MSGS_PER_TX + 1 }, () => withdrawalLog(1000n, 10n));
    expect(() => adaptor.decodeMessages(observedTx(logs))).toThrow(PermanentError);
  });
});

describe('WithdrawalAdaptor.buildPortalCalldata error classification', () => {
  const buildWith = async () => {
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = {
      getBlockData: jest.fn(() => Promise.resolve({})),
    } as any;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const adaptor = await createAdaptor(node, portal, rollup, () =>
      Promise.resolve(encodePlainWithdrawalPayload({ recipient: EthAddress.random(), relayerTip: 0n })),
    );
    return adaptor.buildPortalCalldata(txRef(1, 3), message(), await makePortalContext());
  };

  it('uses PlainWithdrawalExecutor and resolves its payload by content and hash', async () => {
    buildWithdrawalPortalCalldata.mockResolvedValue('0x1234');
    const content = Fr.random();
    const userPayloadHash = Fr.random();
    const recipient = EthAddress.random();
    const userPayload = encodePlainWithdrawalPayload({ recipient, relayerTip: 25n });
    const resolvePayload = jest.fn(() => Promise.resolve(userPayload));
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve({})) } as any;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const adaptor = await createAdaptor(node, portal, rollup, resolvePayload);

    const result = await adaptor.buildPortalCalldata(
      txRef(1, 3),
      message({ content, executor: plainWithdrawalExecutor, userPayloadHash }),
      await makePortalContext(),
    );

    expect(result).toMatchObject({ status: 'success', relayerTip: 25n, screeningAddresses: [recipient] });
    expect(resolvePayload).toHaveBeenCalledWith(content, userPayloadHash);
    const [, args] = buildWithdrawalPortalCalldata.mock.calls[0];
    expect(args.userPayload).toEqual(userPayload);
    expect(decodePlainRelayerPayload(args.relayerPayload)).toEqual({
      tipRecipient: operationExecutor,
      subsidyManager: EthAddress.ZERO,
    });
  });

  it('encodes a compatible configured plain withdrawal subsidy manager', async () => {
    buildWithdrawalPortalCalldata.mockResolvedValue('0x1234');
    plainWithdrawalSubsidyManager = EthAddress.random();
    const asset = EthAddress.random();
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve({})) } as any;
    const portal = {
      address: EthAddress.random(),
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
      getUnderlying: () => Promise.resolve(asset),
      client: {
        readContract: jest.fn(({ functionName }: { functionName: string }) => {
          if (functionName === 'PORTAL') {
            return Promise.resolve(portal.address.toString());
          }
          if (functionName === 'TOKEN') {
            return Promise.resolve(asset.toString());
          }
          return Promise.resolve(plainWithdrawalExecutor.toString());
        }),
      },
    } as any;
    const adaptor = await createAdaptor(node, portal, rollup, () =>
      Promise.resolve(encodePlainWithdrawalPayload({ recipient: EthAddress.random(), relayerTip: 0n })),
    );

    await adaptor.buildPortalCalldata(txRef(1, 3), message(), await makePortalContext());

    const [, args] = buildWithdrawalPortalCalldata.mock.calls[0];
    expect(decodePlainRelayerPayload(args.relayerPayload)).toMatchObject({
      tipRecipient: operationExecutor,
      subsidyManager: plainWithdrawalSubsidyManager,
    });
  });

  it('rejects a malformed plain payload permanently', async () => {
    const resolvePayload = jest.fn(() => Promise.resolve(Buffer.from('bad')));
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve({})) } as any;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const adaptor = await createAdaptor(node, portal, rollup, resolvePayload);
    const malformed = await adaptor.buildPortalCalldata(txRef(1, 3), message(), await makePortalContext());

    expect(malformed).toMatchObject({
      status: 'error',
      reason: expect.stringContaining('Invalid plain withdrawal payload'),
    });
    expect(buildWithdrawalPortalCalldata).not.toHaveBeenCalled();
  });

  it('rejects an unsupported executor before it waits for a payload', async () => {
    const resolvePayload = jest.fn(() => Promise.resolve(undefined));
    const rollup = { archiveAt: jest.fn(() => Promise.resolve(Fr.random())) } as any;
    const node = { getBlockData: jest.fn(() => Promise.resolve({})) } as any;
    const portal = {
      isFrozen: () => Promise.resolve(false),
      listenToFrozen: () => () => {},
      getL2Portal: () => Promise.resolve(l2Portal),
    } as any;
    const adaptor = await createAdaptor(node, portal, rollup, resolvePayload);

    const result = await adaptor.buildPortalCalldata(
      txRef(1, 3),
      message({ executor: EthAddress.random() }),
      await makePortalContext(),
    );

    expect(result).toMatchObject({
      status: 'error',
      reason: 'Automated relaying supports PlainWithdrawalExecutor only',
    });
    expect(resolvePayload).not.toHaveBeenCalled();
  });

  it('maps a PermanentError to error', async () => {
    buildWithdrawalPortalCalldata.mockRejectedValue(new PermanentError('enclave refused to sign'));
    const result = await buildWith();
    expect(result).toMatchObject({ status: 'error', reason: 'enclave refused to sign' });
  });

  it('maps an unexpected error to retry', async () => {
    buildWithdrawalPortalCalldata.mockRejectedValue(new Error('node unreachable'));
    const result = await buildWith();
    expect(result).toMatchObject({ status: 'retry', reason: 'node unreachable' });
  });
});
