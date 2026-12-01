import { Fr } from '@aztec-labs/aztec.js/fields';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { SiblingPath, shaMerkleHash } from '@aztec-labs/foundation/trees';
import { accumulateCheckpointOutHashes, computeCheckpointOutHash } from '@aztec-labs/stdlib/messaging';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import { type CheckpointLogReader, computeAuthorizationWitness } from './authorization_witness.js';
import { PermanentError } from './errors.js';

const LEAF = new Fr(0xa07bn);
const OTHER = new Fr(0xbeefn);
const TX_HASH = TxHash.fromString('0x0000000000000000000000000000000000000000000000000000000000000abc');
const EPOCH = EpochNumber(5);

// One epoch with three checkpoints. The transaction under test is the second transaction of the first block of the
// second checkpoint. Its messages are an argument, so each test picks them.
const CHECKPOINTS = [
  { checkpointNumber: CheckpointNumber(10), startBlock: BlockNumber(100), blockCount: 1 },
  { checkpointNumber: CheckpointNumber(11), startBlock: BlockNumber(101), blockCount: 2 },
  { checkpointNumber: CheckpointNumber(12), startBlock: BlockNumber(103), blockCount: 1 },
];
const RECEIPT = { epochNumber: EPOCH, blockNumber: BlockNumber(101), txIndexInBlock: 1 };

function messagesInEpoch(messagesInTx: Fr[]): Fr[][][][] {
  return [[[[new Fr(1n)]]], [[[new Fr(2n)], messagesInTx], [[new Fr(3n), new Fr(4n)]]], [[[new Fr(5n)]]]];
}

/** The root that L1 stores in the log record of checkpoint 11: the epoch tree through its second checkpoint. */
function outHashOfCheckpoint11(messages: Fr[][][][]): Fr {
  return accumulateCheckpointOutHashes(messages.slice(0, 2).map(computeCheckpointOutHash));
}

/** The root that `MerkleLib.verifyMembership` computes on L1 from a leaf, its index and its path. */
function rootFromPath(leaf: Fr, leafIndex: bigint, path: Fr[]): Fr {
  let node = leaf.toBuffer();
  let index = leafIndex;
  for (const sibling of path) {
    node = index & 1n ? shaMerkleHash(sibling.toBuffer(), node) : shaMerkleHash(node, sibling.toBuffer());
    index >>= 1n;
  }
  return Fr.fromBuffer(node);
}

function setup(
  opts: {
    messagesInTx?: Fr[];
    proven?: bigint;
    pending?: bigint;
    receipt?: object;
    checkpoints?: typeof CHECKPOINTS;
    outboxWitness?: object;
    outHash?: Fr;
  } = {},
) {
  const messages = messagesInEpoch(opts.messagesInTx ?? [OTHER, LEAF]);
  const outboxRequests: unknown[][] = [];
  const chain = {
    getTxReceipt: () => Promise.resolve(opts.receipt ?? RECEIPT),
    getL2ToL1Messages: () => Promise.resolve(messages),
    getCheckpointsData: () => Promise.resolve(opts.checkpoints ?? CHECKPOINTS),
    getL2ToL1MembershipWitness: (...request: unknown[]) => {
      outboxRequests.push(request);
      return Promise.resolve(opts.outboxWitness);
    },
  } as unknown as Parameters<typeof computeAuthorizationWitness>[0]['chain'];
  const rollup: CheckpointLogReader = {
    getProvenCheckpointNumber: () => Promise.resolve(opts.proven ?? 10n),
    getPendingCheckpointNumber: () => Promise.resolve(opts.pending ?? 11n),
    getCheckpointOutHash: () => Promise.resolve(opts.outHash ?? outHashOfCheckpoint11(messages)),
  };
  const witness = computeAuthorizationWitness({ chain, rollup, txHash: TX_HASH, leaf: LEAF });
  return { witness, messages, outboxRequests };
}

describe('computeAuthorizationWitness', () => {
  it.each([
    ['is one of two messages', [OTHER, LEAF]],
    ['occurs twice', [LEAF, OTHER, LEAF]],
  ])(
    'proves a leaf that %s in the transaction against the log record of its checkpoint',
    async (_name, messagesInTx) => {
      const { witness, messages } = setup({ messagesInTx });

      const { path, leafIndex, ...where } = (await witness)!;

      expect(where).toEqual({ fromOutbox: false, checkpointNumber: 11n, epoch: 0n, numCheckpointsInEpoch: 0n });
      expect(rootFromPath(LEAF, leafIndex, path)).toEqual(outHashOfCheckpoint11(messages));
    },
  );

  it('gives the Outbox witness of the node when the checkpoint is proven', async () => {
    const siblingPath = new SiblingPath(2, [new Fr(7n).toBuffer(), new Fr(8n).toBuffer()]);
    const { witness, outboxRequests } = setup({
      proven: 11n,
      outboxWitness: { epochNumber: EPOCH, numCheckpointsInEpoch: 2, leafIndex: 6n, siblingPath },
    });

    expect(await witness).toEqual({
      fromOutbox: true,
      checkpointNumber: 0n,
      epoch: 5n,
      numCheckpointsInEpoch: 2n,
      leafIndex: 6n,
      path: [new Fr(7n), new Fr(8n)],
    });
    expect(outboxRequests).toEqual([[TX_HASH, LEAF, 1]]);
  });

  it.each([
    ['the transaction is not in a block', { receipt: {} }],
    ['the node has no checkpoint for the block', { checkpoints: [CHECKPOINTS[0]!] }],
    ['the checkpoint is not on L1', { pending: 10n }],
    ['the node does not have the Outbox root of a proven checkpoint', { proven: 11n }],
  ])('gives no witness while %s', async (_name, opts) => {
    expect(await setup(opts).witness).toBeUndefined();
  });

  it('fails when the root of the node is not the root in the checkpoint log', async () => {
    await expect(setup({ outHash: new Fr(1n) }).witness).rejects.toThrow(/is not the root in the checkpoint log/);
  });

  it('fails when the transaction did not send the leaf', async () => {
    await expect(setup({ messagesInTx: [OTHER] }).witness).rejects.toThrow(PermanentError);
  });
});
