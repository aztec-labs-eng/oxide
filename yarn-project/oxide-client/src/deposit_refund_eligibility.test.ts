import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr, GrumpkinScalar } from '@aztec/aztec.js/fields';
import { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { SiblingPath } from '@aztec/foundation/trees';
import { AppendOnlyTreeSnapshot } from '@aztec/stdlib/trees';
import { BlockHeader, PartialStateReference, StateReference } from '@aztec/stdlib/tx';

import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { ArchiveRef } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';
import {
  type DepositInbox,
  type DepositRefundCandidate,
  type DepositRefundPortal,
  classifyDepositRefund,
} from './deposit_refund_eligibility.js';
import { PermanentError } from './errors.js';

// The frozen tip absorbed the messages of the first two Inbox trees.
const NEXT_AVAILABLE_LEAF_INDEX = 2048;
const ABSORBED_LEAF_INDEX = 1029n;

/** A message that the L1 Inbox inserted. */
interface InboxMessage {
  hash: string;
  index: bigint;
}

function frozenTipWith(nextAvailableLeafIndex: number): BlockHeader {
  return BlockHeader.empty({
    state: new StateReference(
      new AppendOnlyTreeSnapshot(Fr.random(), nextAvailableLeafIndex),
      PartialStateReference.empty(),
    ),
  });
}

describe('classifyDepositRefund', () => {
  let l2Portal: AztecAddress;
  let freezeArchiveRoot: Fr;
  let frozenTip: BlockHeader;
  let archive: ArchiveRef;
  let portal: DepositRefundPortal;
  let isRefundNullifierSpent: jest.Mock<(nullifier: Fr) => Promise<boolean>>;
  let getL1ToL2MessageMembershipWitness: jest.Mock<ChainDataSource['getL1ToL2MessageMembershipWitness']>;
  let findLeavesIndexes: jest.Mock<ChainDataSource['findLeavesIndexes']>;
  let getBlockData: jest.Mock<ChainDataSource['getBlockData']>;
  let chain: ChainDataSource;
  let inboxMessages: InboxMessage[];
  let getMessageSentEventByHash: jest.Mock<(hash: string, aroundL1BlockNumber: bigint) => Promise<unknown>>;
  let inbox: DepositInbox;

  async function depositAt(messageLeafIndex: bigint): Promise<DepositRefundCandidate> {
    const preimage = {
      sharedSecretSalt: Fr.random(),
      recipient: await AztecAddress.random(),
      amount: 1_000n,
      messageLeafIndex: new Fr(messageLeafIndex),
    };
    const messageKey = await computeDepositMessageHash(
      {
        l1Portal: portal.address,
        l1ChainId: portal.getChainId(),
        l2Portal,
        rollupVersion: await portal.getRollupVersion(),
      },
      preimage,
    );
    return {
      ...preimage,
      messageKey,
      messageLeafIndex,
      l1BlockNumber: 500n + messageLeafIndex,
      recipientMasterNullifierHidingKey: GrumpkinScalar.random(),
    };
  }

  function nullifierOf(deposit: DepositRefundCandidate): Promise<Fr> {
    return computeSiloedDepositMessageNullifier(
      l2Portal,
      deposit.messageKey,
      deposit.recipientMasterNullifierHidingKey,
    );
  }

  /** The L1 Inbox inserted the deposit message at `leafIndex`. */
  function sendToInbox(deposit: DepositRefundCandidate, leafIndex = deposit.messageLeafIndex) {
    inboxMessages.push({ hash: deposit.messageKey.toString(), index: leafIndex });
  }

  /** The frozen L1-to-L2 message tree has the message at `leafIndex`. */
  function holdMessageAt(leafIndex: bigint) {
    getL1ToL2MessageMembershipWitness.mockResolvedValue([leafIndex, SiblingPath.random(L1_TO_L2_MSG_TREE_HEIGHT)]);
  }

  beforeEach(async () => {
    l2Portal = await AztecAddress.random();
    freezeArchiveRoot = Fr.random();
    frozenTip = frozenTipWith(NEXT_AVAILABLE_LEAF_INDEX);
    archive = {
      root: freezeArchiveRoot,
      checkpointNumber: CheckpointNumber(2),
      checkpointEndBlockHeader: frozenTip,
      witnessReferenceBlockNumber: BlockNumber(5),
    };
    isRefundNullifierSpent = jest.fn<(nullifier: Fr) => Promise<boolean>>().mockResolvedValue(false);
    portal = {
      address: EthAddress.random(),
      getChainId: () => 31337n,
      getL2Portal: () => Promise.resolve(l2Portal),
      getRollupVersion: () => Promise.resolve(7n),
      getFreezeArchive: () => Promise.resolve(freezeArchiveRoot),
      isRefundNullifierSpent,
    };
    getL1ToL2MessageMembershipWitness = jest.fn<ChainDataSource['getL1ToL2MessageMembershipWitness']>();
    findLeavesIndexes = jest.fn<ChainDataSource['findLeavesIndexes']>().mockResolvedValue([undefined]);
    getBlockData = jest.fn<ChainDataSource['getBlockData']>();
    chain = { getL1ToL2MessageMembershipWitness, findLeavesIndexes, getBlockData } as unknown as ChainDataSource;
    inboxMessages = [];
    getMessageSentEventByHash = jest.fn((hash: string) => {
      const message = inboxMessages.find(m => m.hash === hash);
      return Promise.resolve(message && { args: { index: message.index, leaf: Fr.fromHexString(message.hash) } });
    });
    inbox = { getMessageSentEventByHash } as unknown as DepositInbox;
  });

  it('classifies an absorbed deposit whose nullifier the frozen tip does not have as a frozen deposit', async () => {
    const deposit = await depositAt(ABSORBED_LEAF_INDEX);
    holdMessageAt(ABSORBED_LEAF_INDEX);

    const eligibility = await classifyDepositRefund(portal, inbox, chain, deposit, archive);

    expect(eligibility).toEqual({ kind: 'frozen-deposit', nullifier: await nullifierOf(deposit) });
    expect(getMessageSentEventByHash).not.toHaveBeenCalled();
    const frozenTipHash = await frozenTip.hash();
    expect(getL1ToL2MessageMembershipWitness).toHaveBeenCalledWith(frozenTipHash, deposit.messageKey);
    expect(findLeavesIndexes).toHaveBeenCalledWith(frozenTipHash, expect.anything(), [eligibility.nullifier]);
  });

  it('classifies an absorbed deposit whose nullifier the frozen tip has as consumed', async () => {
    const deposit = await depositAt(ABSORBED_LEAF_INDEX);
    holdMessageAt(ABSORBED_LEAF_INDEX);
    findLeavesIndexes.mockResolvedValue([
      { l2BlockNumber: BlockNumber(3), l2BlockHash: await frozenTip.hash(), data: 64n },
    ]);

    expect(await classifyDepositRefund(portal, inbox, chain, deposit, archive)).toEqual({
      kind: 'consumed',
      nullifier: await nullifierOf(deposit),
    });
  });

  it.each([
    ['at', BigInt(NEXT_AVAILABLE_LEAF_INDEX)],
    ['past', BigInt(NEXT_AVAILABLE_LEAF_INDEX) + 5n],
  ])('classifies a deposit %s the next available leaf index of the frozen tip as unprocessed', async (_, leafIndex) => {
    const deposit = await depositAt(leafIndex);
    sendToInbox(deposit);

    expect(await classifyDepositRefund(portal, inbox, chain, deposit, archive)).toEqual({
      kind: 'unprocessed-deposit',
      nullifier: await nullifierOf(deposit),
    });
    expect(getL1ToL2MessageMembershipWitness).not.toHaveBeenCalled();
    expect(findLeavesIndexes).not.toHaveBeenCalled();
  });

  it.each([ABSORBED_LEAF_INDEX, BigInt(NEXT_AVAILABLE_LEAF_INDEX)])(
    'classifies a deposit at leaf index %s whose nullifier the portal recorded as refunded',
    async leafIndex => {
      const deposit = await depositAt(leafIndex);
      const nullifier = await nullifierOf(deposit);
      isRefundNullifierSpent.mockImplementation(n => Promise.resolve(n.equals(nullifier)));

      expect(await classifyDepositRefund(portal, inbox, chain, deposit, archive)).toEqual({
        kind: 'refunded',
        nullifier,
      });
      expect(getL1ToL2MessageMembershipWitness).not.toHaveBeenCalled();
      expect(getMessageSentEventByHash).not.toHaveBeenCalled();
    },
  );

  it('judges the deposit against the freeze archive of the portal by default', async () => {
    getBlockData.mockResolvedValue({ checkpointNumber: archive.checkpointNumber, header: frozenTip } as any);
    const deposit = await depositAt(ABSORBED_LEAF_INDEX);
    holdMessageAt(ABSORBED_LEAF_INDEX);

    expect((await classifyDepositRefund(portal, inbox, chain, deposit)).kind).toBe('frozen-deposit');
    expect(getBlockData).toHaveBeenCalledWith({ archive: freezeArchiveRoot });
  });

  it('refuses to use a default archive while the portal is not frozen', async () => {
    freezeArchiveRoot = Fr.ZERO;
    const deposit = await depositAt(ABSORBED_LEAF_INDEX);

    await expect(classifyDepositRefund(portal, inbox, chain, deposit)).rejects.toThrow(/not frozen/);
    expect(isRefundNullifierSpent).not.toHaveBeenCalled();
  });

  it('rejects a preimage that does not hash to the message key', async () => {
    const deposit = { ...(await depositAt(ABSORBED_LEAF_INDEX)), amount: 999n };

    const error = await classifyDepositRefund(portal, inbox, chain, deposit, archive).catch(e => e);
    expect(error).toBeInstanceOf(PermanentError);
    expect(error.message).toMatch(`expected message key ${deposit.messageKey}`);
  });

  // An RPC node can refuse a log read over a large block range. The Inbox message is in the transaction of the
  // `Deposit` event, so a read near that block finds it.
  it('reads the L1 Inbox only near the L1 block of the deposit', async () => {
    const deposit = await depositAt(BigInt(NEXT_AVAILABLE_LEAF_INDEX));
    sendToInbox(deposit);

    await classifyDepositRefund(portal, inbox, chain, deposit, archive);

    expect(getMessageSentEventByHash).toHaveBeenCalledTimes(1);
    expect(getMessageSentEventByHash).toHaveBeenCalledWith(deposit.messageKey.toString(), deposit.l1BlockNumber);
  });

  it.each<[string, (deposit: DepositRefundCandidate) => void]>([
    ['does not have', () => {}],
    ['has at another leaf index', deposit => sendToInbox(deposit, deposit.messageLeafIndex + 1n)],
  ])('rejects an unprocessed deposit whose message the L1 Inbox %s', async (_, send) => {
    const deposit = await depositAt(BigInt(NEXT_AVAILABLE_LEAF_INDEX) + 5n);
    send(deposit);

    await expect(classifyDepositRefund(portal, inbox, chain, deposit, archive)).rejects.toStrictEqual(
      new PermanentError(
        `The L1 Inbox does not have deposit message ${deposit.messageKey} at leaf index ${deposit.messageLeafIndex} near L1 block ${deposit.l1BlockNumber}`,
      ),
    );
  });

  it('rejects a frozen message at a different leaf index than the deposit event', async () => {
    const deposit = await depositAt(ABSORBED_LEAF_INDEX);
    holdMessageAt(ABSORBED_LEAF_INDEX + 1n);

    await expect(classifyDepositRefund(portal, inbox, chain, deposit, archive)).rejects.toStrictEqual(
      new PermanentError(
        `Deposit witness leaf index ${ABSORBED_LEAF_INDEX + 1n} does not match deposit leaf index ${ABSORBED_LEAF_INDEX}`,
      ),
    );
  });

  it('rejects an absorbed leaf index whose message the frozen tree does not have', async () => {
    const deposit = await depositAt(ABSORBED_LEAF_INDEX);
    getL1ToL2MessageMembershipWitness.mockResolvedValue(undefined);

    await expect(classifyDepositRefund(portal, inbox, chain, deposit, archive)).rejects.toStrictEqual(
      new PermanentError(
        `Frozen tip ${await frozenTip.hash()} absorbed leaf index ${ABSORBED_LEAF_INDEX}, but does not have deposit message ${deposit.messageKey}`,
      ),
    );
  });

  describe('a failed read throws and does not give a kind', () => {
    const failure = new Error('rpc unavailable');

    it('when the portal refund nullifier read fails', async () => {
      isRefundNullifierSpent.mockRejectedValue(failure);
      const deposit = await depositAt(BigInt(NEXT_AVAILABLE_LEAF_INDEX));

      await expect(classifyDepositRefund(portal, inbox, chain, deposit, archive)).rejects.toBe(failure);
    });

    it('when the L1-to-L2 message witness read fails', async () => {
      getL1ToL2MessageMembershipWitness.mockRejectedValue(failure);
      const deposit = await depositAt(ABSORBED_LEAF_INDEX);

      await expect(classifyDepositRefund(portal, inbox, chain, deposit, archive)).rejects.toBe(failure);
    });

    it('when the L1 Inbox read fails', async () => {
      getMessageSentEventByHash.mockRejectedValue(failure);
      const deposit = await depositAt(BigInt(NEXT_AVAILABLE_LEAF_INDEX));

      await expect(classifyDepositRefund(portal, inbox, chain, deposit, archive)).rejects.toBe(failure);
    });

    it('when the nullifier tree read fails', async () => {
      findLeavesIndexes.mockRejectedValue(failure);
      const deposit = await depositAt(ABSORBED_LEAF_INDEX);
      holdMessageAt(ABSORBED_LEAF_INDEX);

      await expect(classifyDepositRefund(portal, inbox, chain, deposit, archive)).rejects.toBe(failure);
    });

    it('when the freeze archive read fails', async () => {
      getBlockData.mockRejectedValue(failure);
      const deposit = await depositAt(ABSORBED_LEAF_INDEX);

      await expect(classifyDepositRefund(portal, inbox, chain, deposit)).rejects.toBe(failure);
    });
  });
});
