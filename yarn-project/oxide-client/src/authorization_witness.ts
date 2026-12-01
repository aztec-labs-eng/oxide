// The witness that a depositor presents to a verified portal with its authorization: the path of the authorization
// message to a root of L2 to L1 messages that L1 holds. The root of a checkpoint that is not proven is in the checkpoint
// log of the rollup. The root of a proven checkpoint is in the Outbox. The portal reads the root, so the witness holds
// only where to read it and the path.
import type { Fr } from '@aztec-labs/aztec.js/fields';
import { computeL2ToL1MembershipWitnessFromMessagesInEpoch } from '@aztec-labs/stdlib/messaging';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import { checkpointContainsBlock } from './archive_ref.js';
import type { ChainDataSource } from './chain_data_source.js';
import { PermanentError } from './errors.js';

/** The L1 reads on the Aztec rollup contract that the witness needs. */
export interface CheckpointLogReader {
  getProvenCheckpointNumber(): Promise<bigint>;
  getPendingCheckpointNumber(): Promise<bigint>;
  /** `getCheckpoint(checkpointNumber).outHash`: the root of the epoch's L2 to L1 messages through that checkpoint. */
  getCheckpointOutHash(checkpointNumber: bigint): Promise<Fr>;
}

/** The fields of `MessageRootLib.Witness` on L1. */
export interface AuthorizationWitness {
  /** False: the portal reads the root from the checkpoint log. True: the portal reads it from the Outbox. */
  fromOutbox: boolean;
  /** The checkpoint whose log record holds the root. Zero in an Outbox witness. */
  checkpointNumber: bigint;
  /** The epoch of the Outbox root. Zero in a checkpoint log witness. */
  epoch: bigint;
  /** The number of checkpoints that the Outbox root covers. Zero in a checkpoint log witness. */
  numCheckpointsInEpoch: bigint;
  leafIndex: bigint;
  path: Fr[];
}

/**
 * Builds the witness of one authorization message.
 *
 * It returns `undefined` while L1 has no root for the message: the transaction is not in a block, its checkpoint is
 * not on L1, or the node does not have the Outbox root of a proven checkpoint yet. Call it again later.
 *
 * A witness can go stale. When the proven tip moves past the checkpoint of a checkpoint log witness, the portal
 * rejects that witness, and a new call returns an Outbox witness.
 */
export async function computeAuthorizationWitness(args: {
  chain: Pick<
    ChainDataSource,
    'getTxReceipt' | 'getL2ToL1Messages' | 'getCheckpointsData' | 'getL2ToL1MembershipWitness'
  >;
  rollup: CheckpointLogReader;
  /** The transaction that sent the authorization. */
  txHash: TxHash;
  /** The leaf of the authorization, as `authorizationLeaf` computes it. */
  leaf: Fr;
}): Promise<AuthorizationWitness | undefined> {
  const { chain, rollup, txHash, leaf } = args;
  const { epochNumber, blockNumber, txIndexInBlock } = await chain.getTxReceipt(txHash);
  if (epochNumber === undefined || blockNumber === undefined || txIndexInBlock === undefined) {
    return undefined;
  }

  const [messagesInEpoch, checkpointsData] = await Promise.all([
    chain.getL2ToL1Messages(epochNumber),
    chain.getCheckpointsData({ epoch: epochNumber }),
  ]);
  const checkpointIndex = checkpointsData.findIndex(c => checkpointContainsBlock(c, blockNumber));
  if (checkpointIndex === -1) {
    return undefined;
  }
  const checkpoint = checkpointsData[checkpointIndex]!;
  const blockIndex = blockNumber - checkpoint.startBlock;

  // A transaction can send the same authorization more than once, for example for a portal that the list repeats.
  // Each copy has the same leaf, and each proves the authorization, so the first one is used.
  const messagesInTx = messagesInEpoch[checkpointIndex]?.[blockIndex]?.[txIndexInBlock] ?? [];
  const messageIndexInTx = messagesInTx.findIndex(message => message.equals(leaf));
  if (messageIndexInTx === -1) {
    throw new PermanentError(`Transaction ${txHash} sent no L2 to L1 message with the leaf ${leaf}.`);
  }

  const checkpointNumber = BigInt(checkpoint.checkpointNumber);
  const [proven, pending] = await Promise.all([
    rollup.getProvenCheckpointNumber(),
    rollup.getPendingCheckpointNumber(),
  ]);
  if (checkpointNumber > pending) {
    return undefined;
  }

  if (checkpointNumber <= proven) {
    const witness = await chain.getL2ToL1MembershipWitness(txHash, leaf, messageIndexInTx);
    if (!witness) {
      return undefined;
    }
    return {
      fromOutbox: true,
      checkpointNumber: 0n,
      epoch: BigInt(witness.epochNumber),
      numCheckpointsInEpoch: BigInt(witness.numCheckpointsInEpoch),
      leafIndex: witness.leafIndex,
      path: witness.siblingPath.toFields(),
    };
  }

  // The log record of a checkpoint holds the root of its epoch through that checkpoint. That is the tree of the
  // checkpoints up to and including this one.
  const witness = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
    messagesInEpoch.slice(0, checkpointIndex + 1),
    leaf,
    checkpointIndex,
    blockIndex,
    txIndexInBlock,
    messageIndexInTx,
  );
  const outHash = await rollup.getCheckpointOutHash(checkpointNumber);
  if (!witness.root.equals(outHash)) {
    throw new Error(
      `The root that the node gives for checkpoint ${checkpointNumber} is not the root in the checkpoint log: ` +
        `node=${witness.root} log=${outHash}.`,
    );
  }
  return {
    fromOutbox: false,
    checkpointNumber,
    epoch: 0n,
    numCheckpointsInEpoch: 0n,
    leafIndex: witness.leafIndex,
    path: witness.siblingPath.toFields(),
  };
}
