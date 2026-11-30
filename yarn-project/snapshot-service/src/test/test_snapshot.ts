import { ARCHIVER_DB_VERSION } from '@aztec-labs/archiver';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec-labs/constants';
import { L1ContractsNames } from '@aztec-labs/ethereum/l1-contract-addresses';
import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { L2Block } from '@aztec-labs/stdlib/block';
import { L1PublishedData, PublishedCheckpoint } from '@aztec-labs/stdlib/checkpoint';
import type { NodeInfo } from '@aztec-labs/stdlib/contract';
import type { L1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import {
  computeL2ToL1MembershipWitnessFromMessagesInEpoch,
  updateInboxRollingHash,
} from '@aztec-labs/stdlib/messaging';
import { mockCheckpointAndMessages } from '@aztec-labs/stdlib/testing';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { BlockHeader } from '@aztec-labs/stdlib/tx';
import { NativeWorldStateService, WORLD_STATE_DB_VERSION } from '@aztec-labs/world-state';
import { updateBlockState } from '@aztec-labs/world-state/test';

import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import type { InboxMessage } from '../capture.js';
import { openSnapshotDatabase } from '../snapshot_database.js';
import {
  AZTEC_VERSION,
  SNAPSHOT_FORMAT_VERSION,
  type SnapshotGenesis,
  type SnapshotMeta,
  toGenesisData,
} from '../snapshot_meta.js';

/** Slots are spaced so that every checkpoint of a fixture falls in epoch 0 for the constants below. */
const SLOTS_PER_CHECKPOINT = 10;

/** A short epoch would split a fixture across epochs, which the L2-to-L1 witness fixture does not model. */
const TEST_L1_CONSTANTS: L1RollupConstants = {
  l1StartBlock: 1n,
  l1GenesisTime: 0n,
  slotDuration: 36,
  epochDuration: 1024,
  ethereumSlotDuration: 12,
  proofSubmissionEpochs: 1,
  targetCommitteeSize: 48,
  rollupManaLimit: Number.MAX_SAFE_INTEGER,
};

export interface TestSnapshotOptions {
  checkpointCount?: number;
  blocksPerCheckpoint?: number;
  txsPerBlock?: number;
  messagesPerCheckpoint?: number;
  /** Genesis prefill. Nullifiers must be unique and ascending, which is what the native world state insists on. */
  genesis?: SnapshotGenesis;
  /** Checkpoints above this one stay unproven, so a fixture can exercise the tx-status tips. */
  provenCheckpointNumber?: CheckpointNumber;
  /**
   * Checkpoint numbers whose txs emit no L2-to-L1 messages and no private logs. Such a checkpoint contributes a zero
   * branch to the epoch's outbox tree and nothing to the log index, while still holding a place in the epoch.
   */
  emptyCheckpoints?: number[];
  /** Tag that every private log carries, so one tag has a log in every block. */
  privateLogTag?: Fr;
  /** ENR the source node reports. A capture records it; a reader must never serve it back. */
  nodeEnr?: string;
}

/** A captured snapshot of a synthetic chain, plus the chain it was built from, so tests can assert against both. */
export interface TestSnapshot {
  dataDir: string;
  meta: SnapshotMeta;
  blocks: L2Block[];
  checkpoints: PublishedCheckpoint[];
  /** L1-to-L2 messages by checkpoint number, in the order the L1 Inbox emitted them. */
  messages: Map<number, Fr[]>;
  /** The L1 Outbox roots of the fixture's single epoch. */
  outboxRoots: Fr[];
  cleanup(): Promise<void>;
}

/**
 * Writes a snapshot of a synthetic chain into a temporary directory, in the shape a capture writes.
 *
 * The blocks are built against a real world state, so their headers commit to the roots their own bodies imply and
 * the archive chains as it does on a live chain. That is what lets a reader rebuild the trees and check them, which
 * a hand-made block cannot support.
 */
export async function makeTestSnapshot(options: TestSnapshotOptions = {}): Promise<TestSnapshot> {
  const checkpointCount = options.checkpointCount ?? 3;
  const blocksPerCheckpoint = options.blocksPerCheckpoint ?? 1;
  const txsPerBlock = options.txsPerBlock ?? 2;
  const messagesPerCheckpoint = options.messagesPerCheckpoint ?? 2;
  const emptyCheckpoints = new Set(options.emptyCheckpoints ?? []);
  // The prefill has to stay clear of the keys `0..127` that an empty indexed tree already holds.
  const genesis = options.genesis ?? {
    nullifiers: [new Fr(1_001), new Fr(1_002)],
    publicData: [{ slot: new Fr(2_001), value: new Fr(210) }],
    timestamp: 0n,
  };

  const dataDir = await mkdtemp(join(tmpdir(), 'snapshot-service-test-'));
  const builder = await NativeWorldStateService.ephemeral(toGenesisData(genesis));
  const blocks: L2Block[] = [];
  const checkpoints: PublishedCheckpoint[] = [];
  const messages = new Map<number, Fr[]>();
  try {
    const fork = await builder.fork(BlockNumber.ZERO);
    for (let number = 1; number <= checkpointCount; number++) {
      const checkpointNumber = CheckpointNumber(number);
      const built = await mockCheckpointAndMessages(checkpointNumber, {
        startBlockNumber: BlockNumber(blocks.length + 1),
        numBlocks: blocksPerCheckpoint,
        numTxsPerBlock: txsPerBlock,
        numL1ToL2Messages: messagesPerCheckpoint,
        slotNumber: SlotNumber(number * SLOTS_PER_CHECKPOINT),
        txOptions: {
          numNoteHashes: 2,
          numNullifiers: 2,
          numPublicDataWrites: 1,
          numPrivateLogs: emptyCheckpoints.has(number) ? 0 : 1,
          numL2ToL1Msgs: emptyCheckpoints.has(number) ? 0 : 1,
        },
      });
      // `mockCheckpoint` split in two: the random header gets the root of its real tx effects tree before the state
      // and archive are filled in, because the hint producer checks that root against the body.
      for (const [i, block] of built.checkpoint.blocks.entries()) {
        block.header = BlockHeader.from({
          ...block.header,
          txEffectsTreeRoot: await block.body.computeTxEffectsTreeRoot(),
        });
        await updateBlockState(block, i === 0 ? built.messages : [], fork);
      }
      // The block state is filled in after the checkpoint is made, so the checkpoint's own archive is still the
      // random one it was built with. On a real chain it is the archive of its last block.
      built.checkpoint.header.lastArchiveRoot = built.checkpoint.blocks[0].header.lastArchive.root;
      built.checkpoint.archive = built.checkpoint.blocks[built.checkpoint.blocks.length - 1].archive;
      if (options.privateLogTag) {
        for (const log of built.checkpoint.blocks
          .flatMap(block => block.body.txEffects)
          .flatMap(tx => tx.privateLogs)) {
          log.fields[0] = options.privateLogTag;
        }
      }
      blocks.push(...built.checkpoint.blocks);
      messages.set(number, built.messages);
      checkpoints.push(
        new PublishedCheckpoint(
          built.checkpoint,
          new L1PublishedData(BigInt(number), BigInt(number), Buffer32.random().toString()),
          [],
          { signatureIndices: '0x', signaturesOrAddresses: '0x' },
        ),
      );
    }
    await fork.close();

    const genesisBlockHash = await builder.getInitialHeader().hash();
    const genesisArchiveRoot = Fr.fromBuffer((await builder.getCommitted().getTreeInfo(MerkleTreeId.ARCHIVE)).root);
    const pinnedCheckpointNumber = CheckpointNumber(checkpointCount);
    const meta: SnapshotMeta = {
      formatVersion: SNAPSHOT_FORMAT_VERSION,
      archiverDbVersion: ARCHIVER_DB_VERSION,
      worldStateDbVersion: WORLD_STATE_DB_VERSION,
      aztecVersion: AZTEC_VERSION,
      nodeInfo: makeNodeInfo(options.nodeEnr),
      contractDataCaptured: true,
      pinnedBlockNumber: BlockNumber(blocks.length),
      pinnedCheckpointNumber,
      l1Constants: TEST_L1_CONSTANTS,
      genesis,
      genesisBlockHash,
      genesisArchiveRoot,
      complete: true,
    };

    const roots = outboxRoots(blocks, checkpoints);
    await ingest(
      dataDir,
      meta,
      checkpoints,
      blocks,
      messages,
      roots,
      options.provenCheckpointNumber ?? pinnedCheckpointNumber,
    );
    return {
      dataDir,
      meta,
      blocks,
      checkpoints,
      messages,
      outboxRoots: roots,
      cleanup: () => rm(dataDir, { recursive: true, force: true }),
    };
  } finally {
    await builder.close();
  }
}

/** Writes the synthetic chain through the same stores a capture writes through. */
async function ingest(
  dataDir: string,
  meta: SnapshotMeta,
  checkpoints: PublishedCheckpoint[],
  blocks: L2Block[],
  messages: Map<number, Fr[]>,
  roots: Fr[],
  provenCheckpointNumber: CheckpointNumber,
): Promise<void> {
  const database = await openSnapshotDatabase({ dataDir, genesisBlockHash: meta.genesisBlockHash });
  try {
    await database.meta.set(meta);
    await database.stores.blocks.addCheckpoints(checkpoints);
    await database.stores.logs.addLogs(blocks);
    await database.meta.setLogsCheckpointNumber(meta.pinnedCheckpointNumber);
    await database.stores.blocks.setProvenCheckpointNumber(provenCheckpointNumber);
    await database.stores.blocks.setFinalizedCheckpointNumber(provenCheckpointNumber);
    await database.stores.messages.addL1ToL2Messages(inboxMessages(messages));
    await database.meta.setOutboxRoots(EpochNumber(0), roots);
  } finally {
    await database.close();
  }
}

/**
 * Fabricated L1 block of a checkpoint's Inbox messages: `OFFSET + checkpointNumber`. Offset well past the fixture's
 * L1 start block, so a capture whose Inbox scan starts at the wrong L1 block observably misses messages instead of
 * accidentally finding them at block one.
 */
export const INBOX_MESSAGE_L1_BLOCK_OFFSET = 100;

/**
 * Turns the per-checkpoint messages into the L1 Inbox's own record of them: the compact index the Inbox assigns (the
 * count of messages before it), and the rolling hash that chains every message to its predecessor. The hash comes
 * from the stdlib helper that mirrors the L1 Inbox, so the message store's own chain check stands between the fixture
 * and the code under test.
 */
export function inboxMessages(messages: Map<number, Fr[]>): InboxMessage[] {
  const result: InboxMessage[] = [];
  let inboxRollingHash = Fr.ZERO;
  for (const checkpointNumber of [...messages.keys()].sort((left, right) => left - right)) {
    for (const leaf of messages.get(checkpointNumber)!) {
      inboxRollingHash = updateInboxRollingHash(inboxRollingHash, leaf);
      result.push({
        index: BigInt(result.length),
        leaf,
        l1BlockNumber: BigInt(INBOX_MESSAGE_L1_BLOCK_OFFSET + checkpointNumber),
        inboxRollingHash,
      });
    }
  }
  return result;
}

/**
 * The L1 Outbox roots of the fixture's single epoch: the true root of the epoch's L2-to-L1 message tree in the slot
 * that covers every checkpoint, and zero everywhere else, which is what the Outbox holds once one epoch proof lands.
 *
 * The root comes from the same stdlib tree math the reader uses when it checks a witness, so tests built on this
 * fixture prove the package's own work — the reader groups the epoch's messages from the stores as the fixture
 * groups them here, stores roots per epoch, and picks the covering root — and not that stdlib agrees with the L1
 * Outbox contract. That anchor only exists on L1: the e2e capture reads the real Outbox, and consuming a
 * snapshot-served L2-to-L1 witness against the real Outbox is the recovery kit's e2e to cover.
 */
export function outboxRoots(blocks: L2Block[], checkpoints: PublishedCheckpoint[]): Fr[] {
  const roots = Array.from({ length: MAX_CHECKPOINTS_PER_EPOCH }, () => Fr.ZERO);
  const messagesInEpoch = l2ToL1MessagesInEpoch(blocks, checkpoints);
  // Any message in the epoch gives the same root, so the first one found stands in. A checkpoint or a block that
  // carries none is skipped, which is what makes a fixture with an empty checkpoint work.
  const found = locateFirstMessage(messagesInEpoch);
  if (!found) {
    return roots;
  }
  const { root } = computeL2ToL1MembershipWitnessFromMessagesInEpoch(
    messagesInEpoch,
    found.message,
    found.checkpointIndex,
    found.blockIndex,
    found.txIndex,
  );
  roots[messagesInEpoch.length - 1] = root;
  return roots;
}

/** The position of the epoch's first L2-to-L1 message, or nothing when the epoch holds none. */
function locateFirstMessage(
  messagesInEpoch: Fr[][][][],
): { message: Fr; checkpointIndex: number; blockIndex: number; txIndex: number } | undefined {
  for (const [checkpointIndex, checkpoint] of messagesInEpoch.entries()) {
    for (const [blockIndex, block] of checkpoint.entries()) {
      for (const [txIndex, tx] of block.entries()) {
        if (tx[0] !== undefined) {
          return { message: tx[0], checkpointIndex, blockIndex, txIndex };
        }
      }
    }
  }
  return undefined;
}

/** The epoch's L2-to-L1 messages as checkpoints, blocks, txs, messages. */
export function l2ToL1MessagesInEpoch(blocks: L2Block[], checkpoints: PublishedCheckpoint[]): Fr[][][][] {
  return checkpoints.map(checkpoint =>
    blocks
      .filter(block => block.checkpointNumber === checkpoint.checkpoint.number)
      .map(block => block.body.txEffects.map(txEffect => txEffect.l2ToL1Msgs)),
  );
}

function makeNodeInfo(enr?: string): NodeInfo {
  return {
    nodeVersion: 'test',
    l1ChainId: 31337,
    rollupVersion: 1,
    enr,
    l1ContractAddresses: Object.fromEntries(
      L1ContractsNames.map(name => [name, EthAddress.ZERO]),
    ) as NodeInfo['l1ContractAddresses'],
    protocolContractAddresses: {
      classRegistry: AztecAddress.ZERO,
      feeJuice: AztecAddress.ZERO,
      instanceRegistry: AztecAddress.ZERO,
      multiCallEntrypoint: AztecAddress.ZERO,
    },
    realProofs: false,
    txsLimits: { gas: { daGas: 0, l2Gas: 0 } },
  };
}
