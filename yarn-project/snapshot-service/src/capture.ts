import {
  ARCHIVER_DB_VERSION,
  ArchiverDataStoreUpdater,
  type ArchiverDataStores,
  type MessageStore,
} from '@aztec-labs/archiver';
import { MAX_CHECKPOINTS_PER_EPOCH } from '@aztec-labs/constants';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { L2Block } from '@aztec-labs/stdlib/block';
import { Checkpoint, type CheckpointData, PublishedCheckpoint } from '@aztec-labs/stdlib/checkpoint';
import { getEpochAtSlot } from '@aztec-labs/stdlib/epoch-helpers';
import type { RollupFeeConfigProvider } from '@aztec-labs/stdlib/gas';
import type { AztecNode } from '@aztec-labs/stdlib/interfaces/client';
import type { OutboxRootsReader } from '@aztec-labs/stdlib/messaging';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import {
  INITIAL_NULLIFIER_TREE_SIZE,
  INITIAL_PUBLIC_DATA_TREE_SIZE,
  NativeWorldStateService,
  WORLD_STATE_DB_VERSION,
} from '@aztec-labs/world-state';
import { defaultInitialAccountFeeJuice, getGenesisValues } from '@aztec-labs/world-state/testing';

import { type SnapshotDatabase, openSnapshotDatabase } from './snapshot_database.js';
import {
  AZTEC_VERSION,
  SNAPSHOT_FORMAT_VERSION,
  type SnapshotGenesis,
  type SnapshotMeta,
  type SnapshotMetaStore,
  toGenesisData,
} from './snapshot_meta.js';

/** Blocks fetched from the node per request. Bodies are large, so the page stays small. */
const BLOCK_PAGE = 50;

/** Checkpoints fetched from the node per request. */
const CHECKPOINT_PAGE = 50;

/**
 * A mana limit that no checkpoint reaches. L1 accepted each captured checkpoint, and so checked it against the mana
 * limit of the rollup at that time, so the capture does not check it again.
 */
const UNCHECKED_MANA_LIMIT: RollupFeeConfigProvider = {
  getFeeConfig: () => ({
    manaTarget: 0n,
    manaLimit: BigInt(Number.MAX_SAFE_INTEGER),
    provingCostPerManaInEth: 0n,
    protocolFeeMarginBps: 0,
    l1BlockNumber: 0n,
  }),
};

/** The node APIs a capture needs. */
export type SnapshotSourceNode = Pick<
  AztecNode,
  | 'getNodeInfo'
  | 'getL1Constants'
  | 'getBlockNumber'
  | 'getCheckpointNumber'
  | 'getBlockData'
  | 'getBlocks'
  | 'getCheckpointsData'
  | 'getNullifierMembershipWitness'
  | 'getPublicDataWitness'
>;

/**
 * One L1-to-L2 message as the archiver's message store takes it. The archiver does not export the type, so it is
 * read off the store's own signature and stays in step with it.
 */
export type InboxMessage = Parameters<MessageStore['addL1ToL2Messages']>[0][number];

/** The L1 Inbox reads a capture needs: the messages that built the L1-to-L2 message tree. */
export interface InboxMessageSource {
  /** Messages sent between the two L1 blocks, inclusive, ascending by index. */
  getMessages(fromL1Block: bigint, toL1Block: bigint): Promise<InboxMessage[]>;
}

/** Where a capture reads from: one archival node plus the two L1 contracts, all pinned to one L1 height. */
export interface CaptureSources {
  node: SnapshotSourceNode;
  inbox: InboxMessageSource;
  outbox: OutboxRootsReader;
  /** L1 block every read of this run is taken at: the Inbox scan's upper bound, and the height Outbox roots come from. */
  l1BlockNumber: bigint;
}

export interface CaptureOptions {
  /** Directory the capture is written to. Rerunning a capture in the same directory continues it. */
  dataDir: string;
  /** Defaults to the node's proven tip. Recovery pins this to the frozen block. */
  pinnedBlockNumber?: BlockNumber;
  /**
   * Genesis prefill of the nullifier and public data trees. Discovered by walking the trees at block 0 when omitted;
   * supply it when the node cannot serve reads at block 0, for example with {@link genesisFromConfig}. A supplied
   * prefill must rebuild the archive root of the node's block 0, or the capture stops.
   */
  genesis?: SnapshotGenesis;
  /** L1 block the Inbox scan starts at. Defaults to the rollup's first L1 block. */
  fromL1Block?: bigint;
  mapSizeKb?: number;
  logger?: Logger;
}

/**
 * Captures everything a snapshot service needs to replace an archival node for reads at or below the pinned block.
 *
 * The blocks, checkpoints, tx effects and logs are written through the archiver's own stores, the L1-to-L2 messages
 * through its message store, and what is left — the node info, the rollup constants, the genesis prefill and the L1
 * Outbox roots — into the snapshot meta. Every step skips work that a previous run already did, so a capture that
 * was interrupted continues where it stopped.
 *
 * The stores do most of the checking on the way in: they reject a checkpoint that does not follow the last one, a
 * block whose archive root does not chain, and a message whose rolling hash does not follow its predecessor. The
 * trees are checked against every block header later, when the snapshot is first served.
 */
export async function captureSnapshot(sources: CaptureSources, options: CaptureOptions): Promise<SnapshotMeta> {
  const logger = options.logger ?? createLogger('snapshot-service:capture');
  const { node } = sources;
  const [nodeInfo, l1Constants] = await Promise.all([node.getNodeInfo(), node.getL1Constants()]);
  if (options.pinnedBlockNumber !== undefined && options.pinnedBlockNumber < 1) {
    throw new Error(
      `Cannot pin a snapshot at block ${options.pinnedBlockNumber}. The genesis block holds no chain data, so a ` +
        `capture starts at block 1.`,
    );
  }
  const pinnedBlockNumber = options.pinnedBlockNumber ?? (await node.getBlockNumber('proven'));
  if (pinnedBlockNumber < 1) {
    throw new Error('Cannot capture a snapshot: the node has no proven blocks yet.');
  }

  const genesisBlockData = await node.getBlockData(BlockNumber.ZERO);
  if (!genesisBlockData) {
    throw new Error('Node did not serve the genesis block. A snapshot needs an archival node.');
  }
  const { checkpointNumber: pinnedCheckpointNumber, blockNumber: pinnedBlock } = await resolvePin(
    node,
    pinnedBlockNumber,
    logger,
  );

  const database = await openSnapshotDatabase({
    dataDir: options.dataDir,
    mapSizeKb: options.mapSizeKb,
    genesisBlockHash: genesisBlockData.blockHash,
  });
  try {
    let genesis: SnapshotGenesis;
    if (options.genesis) {
      await assertGenesisBuildsArchiveRoot(options.genesis, genesisBlockData.archive.root);
      genesis = options.genesis;
    } else {
      genesis = await discoverGenesisState(node, genesisBlockData.header.globalVariables.timestamp, logger);
    }
    const existing = await database.meta.get();
    if (existing && !existing.contractDataCaptured) {
      throw new Error('This capture lacks contract indexes. Capture into an empty directory for wallet recovery.');
    }
    // An artifact that already stands at this pin stays servable for the whole rerun. Only a pin that moves up puts
    // the meta ahead of the stores, and only then may `complete` go back down: after a freeze the source node may be
    // gone, and a rerun that added nothing must not be what takes the last good snapshot out of service.
    const stillComplete =
      existing?.complete === true &&
      existing.pinnedBlockNumber === pinnedBlock &&
      existing.pinnedCheckpointNumber === pinnedCheckpointNumber;
    const meta: SnapshotMeta = {
      formatVersion: SNAPSHOT_FORMAT_VERSION,
      archiverDbVersion: ARCHIVER_DB_VERSION,
      worldStateDbVersion: WORLD_STATE_DB_VERSION,
      aztecVersion: AZTEC_VERSION,
      nodeInfo,
      contractDataCaptured: true,
      pinnedBlockNumber: pinnedBlock,
      pinnedCheckpointNumber,
      l1Constants,
      genesis,
      genesisBlockHash: genesisBlockData.blockHash,
      genesisArchiveRoot: genesisBlockData.archive.root,
      complete: stillComplete,
    };
    assertContinues(existing, meta);
    await database.meta.set(meta);

    logger.info(`Capturing blocks 1 to ${pinnedBlock} (checkpoints 1 to ${pinnedCheckpointNumber})`);
    await ingestCheckpoints(node, database, pinnedCheckpointNumber, logger);
    await recordTips(node, database.stores, pinnedCheckpointNumber, logger);
    await ingestL1ToL2Messages(sources, database.stores, options.fromL1Block ?? l1Constants.l1StartBlock, logger);
    const epochs = await checkpointsByEpoch(database.stores, meta);
    await readOutboxRoots(sources, database.meta, epochs, logger);
    await warnOnEpochsWithoutCoveringRoot(database.meta, epochs, logger);

    const complete = { ...meta, complete: true };
    await database.meta.set(complete);
    logger.info(`Captured snapshot at block ${pinnedBlock} into ${options.dataDir}`);
    return complete;
  } finally {
    await database.close();
  }
}

/**
 * A capture always stops on a checkpoint boundary: the block store holds whole checkpoints, and the tree an L2-to-L1
 * witness is proved against is built per checkpoint. A pin inside a checkpoint moves down to the end of the previous
 * one.
 */
async function resolvePin(
  node: SnapshotSourceNode,
  requested: BlockNumber,
  logger: Logger,
): Promise<{ blockNumber: BlockNumber; checkpointNumber: CheckpointNumber }> {
  const blockData = await node.getBlockData(requested);
  if (!blockData) {
    throw new Error(`Node does not have block ${requested}, so it cannot be the pinned block.`);
  }
  const checkpoint = await getCheckpoint(node, blockData.checkpointNumber);
  const lastBlockInCheckpoint = BlockNumber(checkpoint.startBlock + checkpoint.blockCount - 1);
  if (lastBlockInCheckpoint <= requested) {
    return { blockNumber: lastBlockInCheckpoint, checkpointNumber: checkpoint.checkpointNumber };
  }

  const previous = CheckpointNumber(checkpoint.checkpointNumber - 1);
  if (previous < 1) {
    throw new Error(
      `Block ${requested} is inside the first checkpoint, which is not complete at that block. A snapshot must be ` +
        `pinned at the last block of a checkpoint.`,
    );
  }
  const previousData = await getCheckpoint(node, previous);
  const blockNumber = BlockNumber(previousData.startBlock + previousData.blockCount - 1);
  logger.warn(
    `Block ${requested} is inside checkpoint ${checkpoint.checkpointNumber}; pinning at block ${blockNumber}, the ` +
      `last block of checkpoint ${previous}.`,
  );
  return { blockNumber, checkpointNumber: previous };
}

/**
 * Reads exactly one checkpoint by number. A range read starts at the checkpoint asked for, so a node that answered
 * with a later one answered a different question; the pin is derived from this, so it is checked rather than assumed.
 */
async function getCheckpoint(node: SnapshotSourceNode, checkpointNumber: CheckpointNumber): Promise<CheckpointData> {
  const [checkpoint] = await node.getCheckpointsData({ from: checkpointNumber, limit: 1 });
  if (!checkpoint) {
    throw new Error(`Node did not serve checkpoint ${checkpointNumber}. A snapshot needs an archival node.`);
  }
  if (checkpoint.checkpointNumber !== checkpointNumber) {
    throw new Error(
      `Node answered a request for checkpoint ${checkpointNumber} with checkpoint ${checkpoint.checkpointNumber}. A ` +
        `snapshot needs an archival node that holds every checkpoint.`,
    );
  }
  return checkpoint;
}

/** A rerun must continue the same capture, not mix two of them into one directory. */
function assertContinues(existing: SnapshotMeta | undefined, incoming: SnapshotMeta): void {
  if (!existing) {
    return;
  }
  if (incoming.pinnedBlockNumber < existing.pinnedBlockNumber) {
    // Capturing lower would leave blocks and trees above the new pin, which no reader would serve.
    throw new Error(
      `This directory holds a snapshot pinned at block ${existing.pinnedBlockNumber}, above the requested ` +
        `${incoming.pinnedBlockNumber}. Capture into an empty directory.`,
    );
  }
  const differences: string[] = [];
  if (!existing.genesisBlockHash.equals(incoming.genesisBlockHash)) {
    differences.push(`genesis block hash ${existing.genesisBlockHash} -> ${incoming.genesisBlockHash}`);
  }
  if (
    !existing.nodeInfo.l1ContractAddresses.rollupAddress.equals(incoming.nodeInfo.l1ContractAddresses.rollupAddress)
  ) {
    differences.push(
      `rollup address ${existing.nodeInfo.l1ContractAddresses.rollupAddress} -> ` +
        `${incoming.nodeInfo.l1ContractAddresses.rollupAddress}`,
    );
  }
  if (existing.archiverDbVersion !== incoming.archiverDbVersion) {
    differences.push(`archiver db version ${existing.archiverDbVersion} -> ${incoming.archiverDbVersion}`);
  }
  if (differences.length > 0) {
    throw new Error(
      `This directory holds a different snapshot (${differences.join(', ')}). Capture into an empty directory.`,
    );
  }
}

/**
 * Writes whole checkpoints, with their blocks and logs, up to the pinned checkpoint.
 */
async function ingestCheckpoints(
  node: SnapshotSourceNode,
  database: SnapshotDatabase,
  pinnedCheckpointNumber: CheckpointNumber,
  logger: Logger,
): Promise<void> {
  const { stores, meta: metaStore } = database;
  const storedBlocks = await stores.blocks.getLatestCheckpointNumber();
  const storedLogs = await metaStore.getLogsCheckpointNumber();
  // Restarts at the lower of the two watermarks. Both writes are idempotent: the block store accepts a checkpoint it
  // already holds when the archive root matches, and the log store overwrites what it indexed.
  const stored = Math.min(Number(storedBlocks), Number(storedLogs));
  if (stored >= Number(pinnedCheckpointNumber)) {
    logger.info(`Checkpoints up to ${pinnedCheckpointNumber} are already captured`);
    return;
  }
  if (storedLogs < storedBlocks) {
    logger.warn(
      `Blocks are captured up to checkpoint ${storedBlocks} but logs only up to ${storedLogs}; recapturing from ` +
        `checkpoint ${Math.max(1, stored)} to repair them.`,
    );
  }

  for (let from = Math.max(1, stored); from <= Number(pinnedCheckpointNumber); from += CHECKPOINT_PAGE) {
    const limit = Math.min(CHECKPOINT_PAGE, Number(pinnedCheckpointNumber) - from + 1);
    const page = (await node.getCheckpointsData({ from: CheckpointNumber(from), limit })).filter(
      checkpoint => checkpoint.checkpointNumber <= pinnedCheckpointNumber,
    );
    if (page.length !== limit) {
      throw new Error(
        `Node served ${page.length} of the ${limit} checkpoints expected from checkpoint ${from}. A snapshot needs ` +
          `an archival node.`,
      );
    }
    const blocks = await fetchBlocks(node, page);
    const lastInPage = page[page.length - 1].checkpointNumber;
    // Write a page's blocks, its logs and the log watermark in one transaction of the store the archiver substores
    // share, so a run that stops mid-page leaves the page whole or leaves nothing of it. Without that, a crash between
    // the two writes would store blocks whose private logs are missing.
    await database.db.transactionAsync(async () => {
      await new ArchiverDataStoreUpdater(stores, UNCHECKED_MANA_LIMIT).addCheckpoints(
        page.map(checkpoint => publishedCheckpoint(checkpoint, blocks)),
      );
      await stores.logs.addLogs(blocks);
      await metaStore.setLogsCheckpointNumber(lastInPage);
    });
    logger.verbose(`Captured checkpoints ${from} to ${from + page.length - 1}`);
  }
}

/** Fetches every block of the given checkpoints, with bodies, in ascending order. */
async function fetchBlocks(node: SnapshotSourceNode, checkpoints: CheckpointData[]): Promise<L2Block[]> {
  const first = checkpoints[0].startBlock;
  const last = checkpoints[checkpoints.length - 1];
  const total = last.startBlock + last.blockCount - first;
  const blocks: L2Block[] = [];
  for (let from = Number(first); from < Number(first) + total; from += BLOCK_PAGE) {
    const limit = Math.min(BLOCK_PAGE, Number(first) + total - from);
    const page = await node.getBlocks(BlockNumber(from), limit, { includeTransactions: true });
    if (page.length !== limit) {
      throw new Error(
        `Node served ${page.length} of the ${limit} blocks expected from block ${from}. A snapshot needs an ` +
          `archival node that still holds block bodies.`,
      );
    }
    for (const block of page) {
      blocks.push(
        new L2Block(block.archive, block.header, block.body, block.checkpointNumber, block.indexWithinCheckpoint),
      );
    }
  }
  if (blocks.length !== total) {
    throw new Error(`Expected ${total} blocks for checkpoints ${checkpoints[0].checkpointNumber} onwards`);
  }
  return blocks;
}

function publishedCheckpoint(checkpoint: CheckpointData, blocks: L2Block[]): PublishedCheckpoint {
  const blocksInCheckpoint = blocks.filter(block => block.checkpointNumber === checkpoint.checkpointNumber);
  if (blocksInCheckpoint.length !== checkpoint.blockCount) {
    throw new Error(
      `Checkpoint ${checkpoint.checkpointNumber} reports ${checkpoint.blockCount} blocks but the node served ` +
        `${blocksInCheckpoint.length}`,
    );
  }
  return new PublishedCheckpoint(
    new Checkpoint(
      checkpoint.archive,
      checkpoint.header,
      blocksInCheckpoint,
      checkpoint.checkpointNumber,
      checkpoint.feeAssetPriceModifier,
    ),
    checkpoint.l1,
    checkpoint.attestations,
    checkpoint.verbatimAttestations,
  );
}

/**
 * Records the proven and finalized tips, never above the pin. The proposed and checkpointed tips need no recording:
 * the store derives them from what it holds, which stops at the pinned block.
 */
async function recordTips(
  node: SnapshotSourceNode,
  stores: ArchiverDataStores,
  pinnedCheckpointNumber: CheckpointNumber,
  logger: Logger,
): Promise<void> {
  const cap = (tip: CheckpointNumber) => CheckpointNumber(Math.min(Number(tip), Number(pinnedCheckpointNumber)));
  const proven = cap(await node.getCheckpointNumber('proven'));
  const finalized = cap(await node.getCheckpointNumber('finalized'));
  await stores.blocks.setProvenCheckpointNumber(proven);
  await stores.blocks.setFinalizedCheckpointNumber(finalized);
  logger.verbose(`Captured tips: proven checkpoint ${proven}, finalized checkpoint ${finalized}`);
}

/**
 * Scrapes the L1 Inbox and writes its whole message log up to the pinned L1 head.
 *
 * A message does not record the checkpoint that consumes it, so the capture keeps every message the Inbox holds at
 * that head. Each block header tells how many of them the chain consumed, and the world state inserts only those.
 *
 * The scan resumes at the L1 block of the last message already stored, because every later message is in that block
 * or a later one. The message store rejects a gap and checks each rolling hash against its predecessor, so the log is
 * the log the Inbox built.
 */
async function ingestL1ToL2Messages(
  sources: CaptureSources,
  stores: ArchiverDataStores,
  startL1Block: bigint,
  logger: Logger,
): Promise<void> {
  const lastStored = await stores.messages.getLastMessage();
  const fromL1Block = lastStored?.l1BlockNumber ?? startL1Block;
  const messages = await sources.inbox.getMessages(fromL1Block, sources.l1BlockNumber);
  const wanted = messages.filter(message => lastStored === undefined || message.index > lastStored.index);
  await stores.messages.addL1ToL2Messages(wanted);
  logger.info(
    `Captured ${wanted.length} L1 to L2 messages from L1 blocks ${fromL1Block} to ${sources.l1BlockNumber} ` +
      `(${await stores.messages.getTotalL1ToL2MessageCount()} in total)`,
  );
}

/**
 * Groups the captured checkpoints by the epoch their slot falls in, ascending within each epoch.
 *
 * A checkpoint's place in this list is the index the L2-to-L1 witness helper resolves it to, because the helper reads
 * the same epoch query off the same stores. So the list says both which epochs need Outbox roots and which root of an
 * epoch has to cover the last checkpoint of it that the capture holds.
 */
async function checkpointsByEpoch(
  stores: ArchiverDataStores,
  meta: SnapshotMeta,
): Promise<Map<number, CheckpointNumber[]>> {
  const epochs = new Map<number, CheckpointNumber[]>();
  for (let from = 1; from <= Number(meta.pinnedCheckpointNumber); from += CHECKPOINT_PAGE) {
    const limit = Math.min(CHECKPOINT_PAGE, Number(meta.pinnedCheckpointNumber) - from + 1);
    for (const checkpoint of await stores.blocks.getRangeOfCheckpoints(CheckpointNumber(from), limit)) {
      const epoch = Number(getEpochAtSlot(checkpoint.header.slotNumber, meta.l1Constants));
      const checkpoints = epochs.get(epoch);
      if (checkpoints) {
        checkpoints.push(checkpoint.checkpointNumber);
      } else {
        epochs.set(epoch, [checkpoint.checkpointNumber]);
      }
    }
  }
  return epochs;
}

/**
 * Reads the L1 Outbox roots of every epoch the capture covers. The roots are what an L2-to-L1 witness is proved
 * against, and only L1 holds them.
 *
 * An epoch read by an earlier run is left alone, so a rerun costs almost no L1 calls. The one exception is the
 * highest epoch that run reached: a later run that extends the pin adds checkpoints to it, and the root that covered
 * the epoch as it stood then covers none of them. So that epoch is always read again.
 */
async function readOutboxRoots(
  sources: CaptureSources,
  metaStore: SnapshotMetaStore,
  epochs: Map<number, CheckpointNumber[]>,
  logger: Logger,
): Promise<void> {
  const known = (await metaStore.epochsWithOutboxRoots()).map(Number);
  const highestKnown = known.length > 0 ? Math.max(...known) : undefined;
  const settled = new Set(known.filter(epoch => epoch !== highestKnown));
  for (const epoch of [...epochs.keys()].sort((left, right) => left - right)) {
    if (settled.has(epoch)) {
      continue;
    }
    const roots = await sources.outbox.getRoots(EpochNumber(epoch));
    await metaStore.setOutboxRoots(EpochNumber(epoch), roots);
    logger.verbose(`Captured ${roots.filter(root => !root.isZero()).length} Outbox roots for epoch ${epoch}`);
  }
}

/**
 * Warns about a captured epoch whose last checkpoint no Outbox root covers.
 *
 * An epoch proof lands on L1 for a prefix of an epoch's checkpoints, and the Outbox keeps one root per prefix length.
 * A witness for a message in the checkpoint at index `i` needs a non-zero root at index `i` or above, which is what
 * `computeL2ToL1MembershipWitness` looks for. A freeze can leave an epoch part proven, so this is reported and not
 * refused: the rest of the capture is sound, and only the L2-to-L1 witnesses of that epoch are out of reach.
 */
async function warnOnEpochsWithoutCoveringRoot(
  metaStore: SnapshotMetaStore,
  epochs: Map<number, CheckpointNumber[]>,
  logger: Logger,
): Promise<void> {
  for (const [epoch, checkpoints] of [...epochs.entries()].sort(([left], [right]) => left - right)) {
    const lastIndex = checkpoints.length - 1;
    const roots = (await metaStore.getOutboxRoots(EpochNumber(epoch))) ?? [];
    const covered = roots.slice(lastIndex, MAX_CHECKPOINTS_PER_EPOCH).some(root => !root.isZero());
    if (!covered) {
      logger.warn(
        `The L1 Outbox holds no root covering checkpoint ${checkpoints[lastIndex]}, the last of epoch ${epoch} in ` +
          `this capture. L2-to-L1 witnesses for that epoch cannot be built. This is what a freeze part way through ` +
          `an epoch leaves behind.`,
      );
    }
  }
}

/**
 * Walks the nullifier and public data linked lists at block 0. Their genesis prefill (protocol contract nullifiers,
 * prefunded fee balances) predates every block body, so it cannot be known from blocks.
 *
 * Both walks start at key zero and follow the list to its end, skipping the filler keys an empty tree already has.
 * Returns the prefill the world state has to be told about.
 */
async function discoverGenesisState(
  node: SnapshotSourceNode,
  timestamp: bigint,
  logger: Logger,
): Promise<SnapshotGenesis> {
  const genesisBlock = BlockNumber.ZERO;
  const nullifiers: Fr[] = [];
  for (let key = Fr.ZERO; ; ) {
    const witness = await node.getNullifierMembershipWitness(genesisBlock, key);
    if (!witness) {
      throw new Error(
        `Node did not serve the nullifier ${key} at block 0. Pass --genesis-from-config to capture from a pruned node.`,
      );
    }
    if (key.toBigInt() >= BigInt(INITIAL_NULLIFIER_TREE_SIZE)) {
      nullifiers.push(key);
    }
    if (witness.leafPreimage.nextIndex === 0n) {
      break;
    }
    key = witness.leafPreimage.nextKey;
  }

  const publicData: { slot: Fr; value: Fr }[] = [];
  for (let slot = Fr.ZERO; ; ) {
    const witness = await node.getPublicDataWitness(genesisBlock, slot);
    if (!witness) {
      throw new Error(
        `Node did not serve the public data slot ${slot} at block 0. Pass --genesis-from-config to capture from a pruned node.`,
      );
    }
    if (slot.toBigInt() >= BigInt(INITIAL_PUBLIC_DATA_TREE_SIZE)) {
      publicData.push({ slot, value: witness.leafPreimage.leaf.value });
    }
    if (witness.leafPreimage.nextIndex === 0n) {
      break;
    }
    slot = witness.leafPreimage.nextKey;
  }

  logger.info(`Captured ${nullifiers.length} genesis nullifiers and ${publicData.length} genesis public data leaves`);
  return { nullifiers, publicData, timestamp };
}

/**
 * Builds the genesis prefill from the network's genesis config instead of from reads at block 0, so a pruned node can
 * serve the capture. The prefill is what the node itself starts from: the protocol contract nullifiers, plus one fee
 * juice balance for each prefunded account.
 *
 * A network that sets neither test accounts nor the sponsored FPC prefunds nothing, so it passes no accounts.
 */
export async function genesisFromConfig(
  prefundedAccounts: AztecAddress[],
  timestamp: bigint,
  feeJuicePerAccount: Fr = defaultInitialAccountFeeJuice,
): Promise<SnapshotGenesis> {
  const { genesis } = await getGenesisValues(prefundedAccounts, feeJuicePerAccount, [], timestamp);
  return {
    nullifiers: genesis.prefilledNullifiers,
    publicData: genesis.prefilledPublicData.map(leaf => ({ slot: leaf.slot, value: leaf.value })),
    timestamp,
  };
}

/**
 * A supplied prefill is not read from the chain, so it is checked against the chain: the trees it builds must give the
 * archive root of the node's block 0. A prefill that misses one prefunded leaf gives a different root.
 */
async function assertGenesisBuildsArchiveRoot(genesis: SnapshotGenesis, expected: Fr): Promise<void> {
  const worldState = await NativeWorldStateService.ephemeral(toGenesisData(genesis));
  let actual: Fr;
  try {
    actual = Fr.fromBuffer((await worldState.getCommitted().getTreeInfo(MerkleTreeId.ARCHIVE)).root);
  } finally {
    await worldState.close();
  }
  if (!actual.equals(expected)) {
    throw new Error(
      `The supplied genesis prefill builds archive root ${actual}, but the node's block 0 has archive root ` +
        `${expected}. The network prefunded accounts or public data that the prefill does not hold. Supply the ` +
        `prefunded accounts, or omit the prefill so the capture walks block 0 on an archival node.`,
    );
  }
}
