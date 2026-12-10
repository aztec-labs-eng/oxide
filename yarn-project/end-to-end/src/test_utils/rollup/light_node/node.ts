// An in-process Aztec node for tests. No L1, no p2p, no sequencer: a tx is executed and sealed into its own
// block (one block per checkpoint) before sendTx returns. It answers the node API from the same stores and
// world-state queries the full node uses, but does not import @aztec-labs/aztec-node's entry point, which pulls in
// p2p, the validator client, bb-prover and the sequencer (about 2s of module loading).
import { getInitialTestAccountsData } from '@aztec-labs/accounts/testing';
import {
  ArchiverDataSourceBase,
  ArchiverDataStoreUpdater,
  createArchiverDataStores,
  registerProtocolContracts,
  registerStandardContracts,
} from '@aztec-labs/archiver';
import { BlockNumber, CheckpointNumber, EpochNumber, SlotNumber } from '@aztec-labs/foundation/branded-types';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { createLogger } from '@aztec-labs/foundation/log';
import { DateProvider } from '@aztec-labs/foundation/timer';
import { cloneEphemeralStoreFrom, openEphemeralStore } from '@aztec-labs/kv-store/lmdb-v2';
import {
  createTxValidatorForAcceptingTxsOverRPC,
  getDefaultAllowedSetupFunctions,
} from '@aztec-labs/p2p/msg_validators';
import { ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import { LightweightCheckpointBuilder } from '@aztec-labs/prover-client/light';
import {
  AvmSimulatorPool,
  GuardedMerkleTreeOperations,
  PublicContractsDB,
  PublicProcessor,
  PublicProcessorFactory,
  createPublicTxSimulatorForBlockBuilding,
} from '@aztec-labs/simulator/server';
import { STANDARD_MULTI_CALL_ENTRYPOINT_ADDRESS } from '@aztec-labs/standard-contracts/multi-call-entrypoint';
import { CollectionLimitsConfig, PublicSimulatorConfig } from '@aztec-labs/stdlib/avm';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { CommitteeAttestationsAndSigners, type L2Tips } from '@aztec-labs/stdlib/block';
import { Checkpoint, L1PublishedData, PublishedCheckpoint } from '@aztec-labs/stdlib/checkpoint';
import { EmptyL1RollupConstants } from '@aztec-labs/stdlib/epoch-helpers';
import { GasFees, getNetworkTxGasLimits } from '@aztec-labs/stdlib/gas';
import { NullDebugLogStore } from '@aztec-labs/stdlib/logs';
import {
  accumulateCheckpointOutHashes,
  computeCheckpointOutHash,
  computeEpochOutHash,
} from '@aztec-labs/stdlib/messaging';
import { CheckpointHeader, computeBlockHeadersHash } from '@aztec-labs/stdlib/rollup';
import { MerkleTreeId } from '@aztec-labs/stdlib/trees';
import { GlobalVariables, PublicSimulationOutput, type Tx, type TxHash } from '@aztec-labs/stdlib/tx';
import { IpcWorldState, NativeWorldStateService } from '@aztec-labs/world-state/native';
import { getGenesisValues } from '@aztec-labs/world-state/testing';

import { readFileSync } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { LightL1 } from './l1.js';
import { span } from './spans.js';
import { getSponsoredFPCAddress } from './sponsored_fpc.js';

// Use the query modules from the pinned Aztec packages.
const require = createRequire(import.meta.url);
const nodeEntry = pathToFileURL(require.resolve('@aztec-labs/aztec-node'));
const archiverEntry = pathToFileURL(require.resolve('@aztec-labs/archiver'));
const NodeBlockProvider: typeof import('../../../../../node_modules/@aztec-labs/aztec-node/dest/modules/node_block_provider.js').NodeBlockProvider =
  (await import(new URL('./modules/node_block_provider.js', nodeEntry).href)).NodeBlockProvider;
const NodeLogsProvider: typeof import('../../../../../node_modules/@aztec-labs/aztec-node/dest/modules/node_logs_provider.js').NodeLogsProvider =
  (await import(new URL('./modules/node_logs_provider.js', nodeEntry).href)).NodeLogsProvider;
const NodeTxReceiptBuilder: typeof import('../../../../../node_modules/@aztec-labs/aztec-node/dest/modules/node_tx_receipt.js').NodeTxReceiptBuilder =
  (await import(new URL('./modules/node_tx_receipt.js', nodeEntry).href)).NodeTxReceiptBuilder;
const NodeWorldStateQueries: typeof import('../../../../../node_modules/@aztec-labs/aztec-node/dest/modules/node_world_state_queries.js').NodeWorldStateQueries =
  (await import(new URL('./modules/node_world_state_queries.js', nodeEntry).href)).NodeWorldStateQueries;
const UnseenBlockHoldOff: typeof import('../../../../../node_modules/@aztec-labs/aztec-node/dest/modules/unseen_block_hold_off.js').UnseenBlockHoldOff =
  (await import(new URL('./modules/unseen_block_hold_off.js', nodeEntry).href)).UnseenBlockHoldOff;
const OutboxTreesResolver: typeof import('../../../../../node_modules/@aztec-labs/archiver/dest/modules/outbox_trees_resolver.js').OutboxTreesResolver =
  (await import(new URL('./modules/outbox_trees_resolver.js', archiverEntry).href)).OutboxTreesResolver;

type NodeBlockProvider = InstanceType<typeof NodeBlockProvider>;
type NodeLogsProvider = InstanceType<typeof NodeLogsProvider>;
type NodeTxReceiptBuilder = InstanceType<typeof NodeTxReceiptBuilder>;
type NodeWorldStateQueries = InstanceType<typeof NodeWorldStateQueries>;
type OutboxTreesResolver = InstanceType<typeof OutboxTreesResolver>;

const CHAIN_ID = 31337;
/** The Aztec release the node runs, as a real node reports it: callers check its major version. */
const NODE_VERSION: string = JSON.parse(readFileSync(new URL('../package.json', nodeEntry), 'utf8')).version;
/** The rollup version: its L1 rollup's when there is an L1, else 1. */
const versionOf = (l1?: LightL1) => l1?.fixture.rollupVersion ?? 1;
/** The sandbox's L2 gas price, so fee paths see a non-zero fee. */
const GAS_FEES = new GasFees(0, 1_145_010_100_000n);
/** The sandbox's slot timing; the TXE's empty constants give a nonsensical per-checkpoint gas budget. */
const L1_CONSTANTS = { ...EmptyL1RollupConstants, slotDuration: 72, ethereumSlotDuration: 12 };

type CheckpointArgs = ConstructorParameters<typeof Checkpoint>;
type HeaderFields = Parameters<typeof CheckpointHeader.from>[0];
/** What LightweightCheckpointBuilder.completeCheckpoint reads of the builder: private there, read the same way here. */
interface CheckpointBuilderState {
  blocks: CheckpointArgs[2];
  lastArchives: CheckpointArgs[0][];
  inboxRollingHash: HeaderFields['inboxRollingHash'];
  previousCheckpointOutHashes: Parameters<typeof accumulateCheckpointOutHashes>[0];
  checkpointNumber: CheckpointArgs[3];
  feeAssetPriceModifier: CheckpointArgs[4];
  constants: Pick<HeaderFields, 'slotNumber' | 'coinbase' | 'feeRecipient' | 'gasFees'>;
}

/**
 * LightweightCheckpointBuilder.completeCheckpoint without the blobs: its blobsHash needs KZG commitments (about
 * 3s to initialise), and nothing an app reads depends on it. Every other header field is computed the same way.
 */
async function completeCheckpointWithoutBlobs(b: CheckpointBuilderState): Promise<Checkpoint> {
  const blocks = b.blocks;
  const checkpointOutHash = computeCheckpointOutHash(
    blocks.map(block => block.body.txEffects.map(tx => tx.l2ToL1Msgs)),
  );
  const header = CheckpointHeader.from({
    lastArchiveRoot: b.lastArchives[0]!.root,
    blobsHash: Fr.ZERO,
    inboxRollingHash: b.inboxRollingHash,
    epochOutHash: accumulateCheckpointOutHashes([...b.previousCheckpointOutHashes, checkpointOutHash]),
    blockHeadersHash: await computeBlockHeadersHash(blocks.map(block => block.header)),
    slotNumber: b.constants.slotNumber,
    timestamp: blocks[blocks.length - 1]!.timestamp,
    coinbase: b.constants.coinbase,
    feeRecipient: b.constants.feeRecipient,
    gasFees: b.constants.gasFees,
    totalManaUsed: blocks.reduce((acc: Fr, block) => acc.add(block.header.totalManaUsed), Fr.ZERO),
    accumulatedFees: blocks.reduce((acc: Fr, block) => acc.add(block.header.totalFees), Fr.ZERO),
  });
  return new Checkpoint(
    b.lastArchives[b.lastArchives.length - 1]!,
    header,
    blocks,
    b.checkpointNumber,
    b.feeAssetPriceModifier,
  );
}

type QueriesDeps = ConstructorParameters<typeof NodeWorldStateQueries>[0];
type ReceiptDeps = ConstructorParameters<typeof NodeTxReceiptBuilder>[0];
/** The `i`th parameter of `T[K]`, so a method handed straight to a node component keeps its types. */
type Arg<T, K extends keyof T, I extends number> = T[K] extends (...args: infer P) => unknown ? P[I] : never;

class LightArchiver extends ArchiverDataSourceBase {
  updater = new ArchiverDataStoreUpdater(this.stores);
  /** Witnesses against the Outbox roots the light node settles on L1, when it has an L1. */
  outboxTrees?: OutboxTreesResolver;
  /**
   * With an L1: the L1 block each checkpoint was proven in, and L1's finalized block. A checkpoint is finalized once
   * the L1 block that proved it is, as the archiver derives it.
   */
  finality?: { provenAt: Map<number, number>; finalizedL1Block: () => number };
  /** Every private log tag (first field) a block has emitted, as the log store keys them. */
  readonly privateTags = new Set<string>();
  private async finalizedTip(tip: L2Tips['finalized']) {
    if (!this.finality) return tip;
    let finalized = 0;
    for (const [checkpoint, l1Block] of this.finality.provenAt)
      if (l1Block <= this.finality.finalizedL1Block()) finalized = checkpoint;
    if (finalized > (await this.stores.blocks.getFinalizedCheckpointNumber()))
      await this.stores.blocks.setFinalizedCheckpointNumber(CheckpointNumber(finalized));
    return (await this.stores.blocks.getL2Frontier(this.initialBlockHash)).tips.finalized;
  }
  addCheckpoints(checkpoints: PublishedCheckpoint[]) {
    return this.updater.addCheckpoints(checkpoints);
  }
  getRollupAddress() {
    return Promise.resolve(EthAddress.ZERO);
  }
  getRegistryAddress() {
    return Promise.resolve(EthAddress.ZERO);
  }
  getL1Constants() {
    return Promise.resolve(L1_CONSTANTS);
  }
  getGenesisValues() {
    return Promise.resolve({ genesisArchiveRoot: this.genesisArchiveRoot });
  }
  getL1Timestamp() {
    return Promise.resolve(undefined);
  }
  async getL2Tips() {
    return (await this.getL2Frontier()).tips;
  }
  getL1SyncPoint() {
    return Promise.resolve(undefined);
  }
  async getL2Frontier() {
    const number = await this.stores.blocks.getLatestL2BlockNumber();
    const data = await this.stores.blocks.getBlockData({ number });
    if (!data) throw new Error(`light node: no block ${number}`);
    const [checkpoint] = await this.stores.blocks.getRangeOfCheckpoints(CheckpointNumber.fromBlockNumber(number), 1);
    const block = { number, hash: data.blockHash.toString() };
    const tip = {
      block,
      checkpoint: {
        number: checkpoint!.checkpointNumber,
        hash: checkpoint!.header.hash().toString(),
      },
    };
    return {
      tips: {
        proposed: block,
        proven: tip,
        finalized: await this.finalizedTip(tip),
        checkpointed: tip,
      },
      proposedCheckpoint: undefined,
      l1SyncPoint: undefined,
      latestBlockHeader: data.header,
      checkpointedCheckpoint: { header: checkpoint!.header, l1: checkpoint!.l1 },
      pendingChainValidationStatus: { valid: true as const },
    };
  }
  getSyncedL2SlotNumber() {
    return this.getBlockNumber().then((n: number) => SlotNumber(n));
  }
  getSyncedL2EpochNumber() {
    return this.getBlockNumber().then((n: number) => EpochNumber(n));
  }
  isEpochComplete() {
    return Promise.resolve(true);
  }
  syncImmediate() {
    return Promise.resolve();
  }
  getL2ToL1MembershipWitness(txHash: TxHash, message: Fr, messageIndexInTx?: number) {
    return (
      this.outboxTrees?.getL2ToL1MembershipWitness(txHash, message, messageIndexInTx) ?? Promise.resolve(undefined)
    );
  }
  getTxEffectMembershipWitness() {
    return Promise.resolve(undefined);
  }
}

class WorldStateSync {
  blockNumber = BlockNumber.ZERO;
  constructor(readonly ws: NativeWorldStateService) {}
  syncImmediate() {
    return Promise.resolve(this.blockNumber);
  }
  getCommitted() {
    return this.ws.getCommitted();
  }
  fork(block?: number) {
    return this.ws.fork(block === undefined ? undefined : BlockNumber(block));
  }
  getSnapshot(block: number) {
    return this.ws.getSnapshot(BlockNumber(block));
  }
  getVerifiedSnapshot(block: number) {
    return Promise.resolve(this.getSnapshot(block));
  }
  status() {
    return Promise.resolve({ syncSummary: { latestBlockNumber: this.blockNumber } });
  }
}

/** Txs never wait in a pool: sendTx returns once its block is sealed. */
/** The txs a node has accepted and not yet mined, as a full node's pool reports them. */
const poolOf = (pending: Map<string, Tx>) => ({
  getTxStatus: (hash: TxHash) => Promise.resolve(pending.has(hash.toString()) ? ('pending' as const) : undefined),
  getTxByHashFromPool: (hash: TxHash) => Promise.resolve(pending.get(hash.toString())),
  getTxsByHashFromPool: (hashes: TxHash[]) => Promise.resolve(hashes.map(hash => pending.get(hash.toString()))),
});

export interface LightNode {
  node: LightAztecNode;
  stop(): Promise<void>;
  timings: Record<string, number>;
  /** Writes the node's stores under `dir` once queued blocks are sealed, and returns its in-memory state. */
  snapshot(dir: string): Promise<LightNodeState>;
}

/** What a light node keeps outside its stores, so a restored one carries on where the snapshot was taken. */
export interface LightNodeState {
  blockNumber: number;
  lastTimestamp: string;
  inboxRollingHash: string;
  provenAt: [number, number][];
  privateTags: string[];
}

/** World-state LMDB map sizes, as NativeWorldStateService.tmp sizes them. */
const WS_MAP_KB = 256 * 1024;
const WS_MAP_SIZES = {
  archiveTreeMapSizeKb: WS_MAP_KB,
  nullifierTreeMapSizeKb: WS_MAP_KB,
  noteHashTreeMapSizeKb: WS_MAP_KB,
  messageTreeMapSizeKb: WS_MAP_KB,
  publicDataTreeMapSizeKb: WS_MAP_KB,
};

/** A world state over a private copy of the stores a snapshot wrote to `dir`. */
async function worldStateFrom(
  dir: string,
  genesis: Parameters<typeof IpcWorldState.spawn>[2],
): Promise<NativeWorldStateService> {
  const dataDir = await mkdtemp(join(tmpdir(), 'aztec-world-state-'));
  await cp(dir, dataDir, { recursive: true });
  const { WorldStateInstrumentation } = await import('@aztec-labs/world-state');
  const { getTelemetryClient } = await import('@aztec-labs/telemetry-client');
  const instrumentation = new WorldStateInstrumentation(getTelemetryClient());
  const instance = await IpcWorldState.spawn(dataDir, WS_MAP_SIZES, genesis, instrumentation, undefined, 1);
  // The service's constructor and init are private: its own factory spawns a fresh store, where this one reopens
  // a snapshot's copy.
  const Service = NativeWorldStateService as unknown as new (...args: unknown[]) => NativeWorldStateService;
  const ws = new Service(instance, instrumentation, createLogger('world-state:database'), genesis, () =>
    rm(dataDir, { recursive: true, force: true }),
  );
  await (ws as unknown as { init(): Promise<void> }).init();
  return ws;
}

/** The AztecNode methods apps and the PXE call, answered in process. */
export class LightAztecNode {
  readonly worldStateQueries: NodeWorldStateQueries;
  readonly blockProvider: NodeBlockProvider;
  readonly logsProvider: NodeLogsProvider;
  readonly txReceiptBuilder: NodeTxReceiptBuilder;
  private readonly log = createLogger('light-node');
  /**
   * How long an accepted tx waits for its block. 0 mines it before sendTx returns; a sequencer's wait instead leaves
   * it pending for that long, which a client watching a tx between sent and mined needs to see.
   */
  inclusionDelayMs = 0;
  readonly blockListeners = new Set<() => void>();
  /** Called after each block this node builds; returns the unsubscribe. */
  onBlock(listener: () => void): () => void {
    this.blockListeners.add(listener);
    return () => this.blockListeners.delete(listener);
  }
  private readonly pending = new Map<string, Tx>();
  private get version() {
    return versionOf(this.l1);
  }

  constructor(
    readonly archiver: LightArchiver,
    readonly sync: WorldStateSync,
    private readonly avm: AvmSimulatorPool,
    private readonly nextGlobals: () => GlobalVariables,
    private readonly build: (tx: Tx) => Promise<void>,
    private readonly buildEmpty: (minTimestamp?: bigint) => Promise<void>,
    private readonly unwind: (to: BlockNumber, repool: (hashes: string[]) => void) => Promise<void>,
    private readonly l1?: LightL1,
  ) {
    const holdOff = new UnseenBlockHoldOff(archiver, { byNumberWaitMs: 0, byHashWaitMs: 0 }, this.log);
    this.worldStateQueries = new NodeWorldStateQueries({
      // Only the reads the queries make; the light node has no synchronizer to start or stop.
      worldStateSynchronizer: sync as unknown as QueriesDeps['worldStateSynchronizer'],
      blockSource: archiver,
      l1ToL2MessageSource: archiver,
      holdOff,
      log: this.log,
    });
    this.blockProvider = new NodeBlockProvider(archiver, holdOff);
    this.logsProvider = new NodeLogsProvider(archiver, holdOff);
    this.txReceiptBuilder = new NodeTxReceiptBuilder({
      // Only the pool reads a receipt makes.
      p2pClient: poolOf(this.pending) as unknown as ReceiptDeps['p2pClient'],
      blockSource: archiver,
      debugLogStore: new NullDebugLogStore(),
    });
  }

  // Node info and fees
  async getNodeInfo() {
    const gas = getNetworkTxGasLimits({} as never, L1_CONSTANTS as never);
    return {
      nodeVersion: NODE_VERSION,
      l1ChainId: CHAIN_ID,
      rollupVersion: this.version,
      enr: undefined,
      l1ContractAddresses: await this.getL1ContractAddresses(),
      protocolContractAddresses: await this.getProtocolContractAddresses(),
      realProofs: false,
      txsLimits: { gas: { daGas: gas.daGas, l2Gas: gas.l2Gas } },
    };
  }
  getL1ContractAddresses() {
    const zero = EthAddress.ZERO;
    if (this.l1)
      return Promise.resolve(
        Object.fromEntries(Object.entries(this.l1.fixture.addresses).map(([k, v]) => [k, EthAddress.fromString(v)])),
      );
    return Promise.resolve({
      rollupAddress: zero,
      registryAddress: zero,
      inboxAddress: zero,
      outboxAddress: zero,
      feeJuiceAddress: zero,
      stakingAssetAddress: zero,
      feeJuicePortalAddress: zero,
      coinIssuerAddress: zero,
      rewardDistributorAddress: zero,
      governanceProposerAddress: zero,
      governanceAddress: zero,
      slashFactoryAddress: zero,
      feeAssetHandlerAddress: zero,
      stakingAssetHandlerAddress: zero,
    });
  }
  getProtocolContractAddresses() {
    return Promise.resolve({
      classRegistry: ProtocolContractAddress.ContractClassRegistry,
      feeJuice: ProtocolContractAddress.FeeJuice,
      instanceRegistry: ProtocolContractAddress.ContractInstanceRegistry,
      multiCallEntrypoint: STANDARD_MULTI_CALL_ENTRYPOINT_ADDRESS,
    });
  }
  getNodeVersion() {
    return Promise.resolve(NODE_VERSION);
  }
  getVersion() {
    return Promise.resolve(this.version);
  }
  getChainId() {
    return Promise.resolve(CHAIN_ID);
  }
  getEncodedEnr() {
    return Promise.resolve(undefined);
  }
  isReady() {
    return Promise.resolve(true);
  }
  getL1Constants() {
    return Promise.resolve(L1_CONSTANTS);
  }
  getCurrentMinFees() {
    return Promise.resolve(GAS_FEES);
  }
  getPredictedMinFees() {
    return Promise.resolve([GAS_FEES, GAS_FEES, GAS_FEES, GAS_FEES]);
  }
  getMaxPriorityFees() {
    return Promise.resolve(GasFees.empty());
  }
  async getAllowedPublicSetup() {
    return getDefaultAllowedSetupFunctions();
  }
  registerContractFunctionSignatures() {
    return Promise.resolve();
  }

  // Chain
  getChainTips() {
    return this.archiver.getL2Tips();
  }
  getBlockNumber() {
    return this.archiver.getBlockNumber();
  }
  async getCheckpointNumber() {
    return (await this.archiver.getL2Tips()).checkpointed.checkpoint.number;
  }
  getBlock(param: Arg<NodeBlockProvider, 'getBlock', 0>, options = {}) {
    return this.blockProvider.getBlock(param, options);
  }
  getBlockData(param: Arg<NodeBlockProvider, 'getBlockData', 0>) {
    return this.blockProvider.getBlockData(param);
  }
  getBlocks(from: Arg<NodeBlockProvider, 'getBlocks', 0>, limit: Arg<NodeBlockProvider, 'getBlocks', 1>, options = {}) {
    return this.blockProvider.getBlocks(from, limit, options);
  }
  getCheckpoint(param: Arg<NodeBlockProvider, 'getCheckpoint', 0>, options = {}) {
    return this.blockProvider.getCheckpoint(param, options);
  }
  getCheckpoints(
    from: Arg<NodeBlockProvider, 'getCheckpoints', 0>,
    limit: Arg<NodeBlockProvider, 'getCheckpoints', 1>,
    options = {},
  ) {
    return this.blockProvider.getCheckpoints(from, limit, options);
  }
  getCheckpointsData(query: Arg<LightArchiver, 'getCheckpointsData', 0>) {
    return this.archiver.getCheckpointsData(query);
  }
  async getWorldStateSyncStatus() {
    const [summary, tips] = await Promise.all([this.sync.ws.getStatusSummary(), this.archiver.getL2Tips()]);
    return {
      latestBlockNumber: this.sync.blockNumber,
      latestBlockHash: tips.proposed.hash,
      finalizedBlockNumber: summary.finalizedBlockNumber,
      oldestHistoricBlockNumber: summary.oldestHistoricalBlock,
      treesAreSynched: summary.treesAreSynched,
    };
  }
  /**
   * Removes the world state of the blocks before `block`, as a full node with a rolling history retention does: only up
   * to the finalized block, and a query at a removed block fails after. The node prunes only when a test asks it to.
   */
  async pruneHistoryBefore(block: number) {
    const finalized = (await this.archiver.getL2Tips()).finalized.block.number;
    if (block > finalized) throw new Error(`light node: block ${block} is past the finalized block ${finalized}`);
    await this.sync.ws.setFinalized(BlockNumber(finalized));
    await this.sync.ws.removeHistoricalBlocks(BlockNumber(block));
  }

  // Contracts and logs
  getContractClass(id: Fr) {
    return this.archiver.getContractClass(id);
  }
  async getContract(address: AztecAddress, referenceBlock: Arg<NodeBlockProvider, 'getBlockData', 0> = 'latest') {
    const blockData = await this.getBlockData(referenceBlock);
    if (!blockData)
      throw new Error(`light node: reference block ${(await import('node:util')).inspect(referenceBlock)} not found`);
    return this.archiver.getContract(address, blockData.header.globalVariables.timestamp);
  }
  async getPrivateLogsByTags(query: Arg<NodeLogsProvider, 'getPrivateLogsByTags', 0>) {
    // The PXE asks for windows of up to 100 tags, nearly all unused, and the store scans a range per tag. Ask it only
    // for tags some block has emitted; the rest have no logs.
    const tags = query.tags ?? [];
    const known = tags.flatMap((entry, i) =>
      this.archiver.privateTags.has(('tag' in entry ? entry.tag.value : entry.value).toString()) ? [i] : [],
    );
    const found = await this.logsProvider.getPrivateLogsByTags({
      ...query,
      tags: known.map(i => tags[i]),
    });
    const out: unknown[][] = tags.map(() => []);
    known.forEach((i, j) => (out[i] = found[j]!));
    return out;
  }
  getPublicLogsByTags(query: Arg<NodeLogsProvider, 'getPublicLogsByTags', 0>) {
    return this.logsProvider.getPublicLogsByTags(query);
  }

  // Txs
  /** Txs this node mined, as a full node's pool keeps them after inclusion (getTxByHash serves them). */
  private readonly mined = new Map<string, Tx>();
  /** Txs whose block is being built for their sendTx. */
  private readonly building = new Map<string, Tx>();
  /** While held, as a paused sequencer, a sent tx waits in the pool and no block includes it. */
  private held = false;
  async sendTx(tx: Tx) {
    const valid = await this.isValidTx(tx);
    if (valid.result !== 'valid') throw new Error(`Invalid tx: ${valid.reason.join(', ')}`);
    const hash = (await tx.getTxHash()).toString();
    if (this.held) {
      this.pending.set(hash, tx);
      return;
    }
    if (!this.inclusionDelayMs) {
      // Its block is visible before build returns, and a reader of the block's logs fetches it by hash, as Oxide's
      // relayer does. Not in `pending`, which a resumed sequencer would build again.
      this.building.set(hash, tx);
      try {
        await this.build(tx);
        this.mined.set(hash, tx);
      } finally {
        this.building.delete(hash);
      }
      return;
    }
    this.pending.set(hash, tx);
    setTimeout(() => {
      this.build(tx)
        .then(() => this.mined.set(hash, tx))
        .catch(err => this.log.error(`pending tx ${hash} was not mined`, err))
        .finally(() => this.pending.delete(hash));
    }, this.inclusionDelayMs);
  }
  getTxReceipt(txHash: TxHash, options?: Arg<NodeTxReceiptBuilder, 'getTxReceipt', 1>) {
    return this.txReceiptBuilder.getTxReceipt(txHash, options);
  }
  getTxEffect(txHash: TxHash) {
    return this.archiver.getTxEffect(txHash);
  }
  getTxByHash(txHash: TxHash) {
    return Promise.resolve(this.poolTx(txHash.toString()));
  }
  getTxsByHash(txHashes: TxHash[]) {
    return Promise.resolve(txHashes.flatMap(hash => this.poolTx(hash.toString()) ?? []));
  }
  /** A sent tx, from the pool until mined, as a full node serves it. */
  private poolTx(hash: string) {
    return this.mined.get(hash) ?? this.building.get(hash) ?? this.pending.get(hash);
  }
  getPendingTxs() {
    return Promise.resolve([]);
  }
  getPendingTxCount() {
    return Promise.resolve(this.pending.size);
  }
  async isValidTx(
    tx: Tx,
    { isSimulation, skipFeeEnforcement }: { isSimulation?: boolean; skipFeeEnforcement?: boolean } = {},
  ) {
    const globals = this.nextGlobals();
    const gas = getNetworkTxGasLimits({} as never, L1_CONSTANTS as never);
    const validator = createTxValidatorForAcceptingTxsOverRPC(this.sync.getCommitted(), this.archiver, undefined, {
      timestamp: globals.timestamp,
      blockNumber: globals.blockNumber,
      l1ChainId: CHAIN_ID,
      rollupVersion: this.version,
      setupAllowList: await getDefaultAllowedSetupFunctions(),
      gasFees: skipFeeEnforcement ? GasFees.empty() : GAS_FEES,
      skipFeeEnforcement,
      isSimulation,
      txsPermitted: true,
      maxTxL2Gas: gas.l2Gas,
      maxTxDAGas: gas.daGas,
    } as never);
    return validator.validateTx(tx);
  }
  /** As the full node's NodePublicCallsSimulator, on a fork of the latest block with the next block's globals. */
  async simulatePublicCalls(tx: Tx, skipFeeEnforcement = false) {
    const fork = await this.sync.fork();
    try {
      const config = PublicSimulatorConfig.from({
        skipFeeEnforcement,
        collectDebugLogs: true,
        collectHints: false,
        collectCallMetadata: true,
        collectStatistics: false,
        collectionLimits: CollectionLimitsConfig.from({ maxDebugLogMemoryReads: 125_000 }),
      });
      const contractsDB = new PublicContractsDB(this.archiver);
      const factory = new PublicProcessorFactory(this.archiver, this.avm, new DateProvider());
      const processor = factory.create(fork, this.nextGlobals(), config, contractsDB);
      const [processed, failed, , returns, debugLogs] = await processor.process([tx]);
      if (failed.length) throw failed[0]!.error;
      const [p] = processed;
      return new PublicSimulationOutput(
        p!.revertReason,
        p!.globalVariables,
        p!.txEffect,
        returns,
        p!.gasUsed,
        debugLogs,
      );
    } finally {
      await fork.close();
    }
  }

  // Debug: what the local network's automine offers tests.
  async warpL2TimeAtLeastBy(seconds: number) {
    const latest = (await this.getBlockData('latest'))!.header.globalVariables.timestamp;
    await this.warpL2TimeAtLeastTo(Number(latest) + seconds);
  }
  async warpL2TimeAtLeastTo(timestamp: number) {
    await this.l1?.warpTo(timestamp);
    await this.buildEmpty(BigInt(timestamp));
  }
  mineBlock() {
    return this.buildEmpty();
  }
  async prove() {
    return this.getCheckpointNumber();
  }
  // Admin: the local network's sequencer pause.
  pauseSequencer() {
    this.held = true;
    return Promise.resolve();
  }
  /** Includes every tx waiting in the pool, each in a block of its own, then includes each new one as it arrives. */
  async resumeSequencer() {
    this.held = false;
    for (const [hash, tx] of [...this.pending]) {
      await this.build(tx);
      this.pending.delete(hash);
      this.mined.set(hash, tx);
    }
  }
  /**
   * Rolls the chain back to `blockNumber`, as a node does when L1 drops the checkpoints after it: the archiver's prune
   * of its stores, the world state unwound, and the rollup's tips on L1 set back. The removed blocks' txs go back to
   * the pool, and the next block includes them, unless the sequencer is held. Refuses a finalized block, and one
   * that took L1-to-L2 messages, whose re-insertion it does not model.
   */
  async unwindTo(blockNumber: number) {
    // Back in the pool before their blocks go, as a node's pool keeps them: a receipt read in between finds each
    // still mined or already pending, never dropped.
    await this.unwind(BlockNumber(blockNumber), hashes => {
      for (const hash of hashes) {
        const tx = this.mined.get(hash);
        if (!tx) continue;
        this.mined.delete(hash);
        this.pending.set(hash, tx);
      }
    });
    if (!this.held) await this.resumeSequencer();
  }

  // Trees
  findLeavesIndexes(
    block: Arg<NodeWorldStateQueries, 'findLeavesIndexes', 0>,
    treeId: Arg<NodeWorldStateQueries, 'findLeavesIndexes', 1>,
    leaves: Arg<NodeWorldStateQueries, 'findLeavesIndexes', 2>,
  ) {
    return this.worldStateQueries.findLeavesIndexes(block, treeId, leaves);
  }
  getBlockHashMembershipWitness(
    block: Arg<NodeWorldStateQueries, 'getBlockHashMembershipWitness', 0>,
    blockHash: Arg<NodeWorldStateQueries, 'getBlockHashMembershipWitness', 1>,
  ) {
    return this.worldStateQueries.getBlockHashMembershipWitness(block, blockHash);
  }
  getBlockHashMembershipWitnessAtArchive(
    reference: Arg<NodeWorldStateQueries, 'getBlockHashMembershipWitnessAtArchive', 0>,
    blockHash: Arg<NodeWorldStateQueries, 'getBlockHashMembershipWitnessAtArchive', 1>,
  ) {
    return this.worldStateQueries.getBlockHashMembershipWitnessAtArchive(reference, blockHash);
  }
  getNoteHashMembershipWitness(
    block: Arg<NodeWorldStateQueries, 'getNoteHashMembershipWitness', 0>,
    noteHash: Arg<NodeWorldStateQueries, 'getNoteHashMembershipWitness', 1>,
  ) {
    return this.worldStateQueries.getNoteHashMembershipWitness(block, noteHash);
  }
  /**
   * As the local network's sequencer: messages L1 has mined since the last block go into a new (empty) block before a
   * message query answers, so a caller polling for its message sees it without sending a tx.
   */
  private async absorbL1Messages() {
    if (this.l1?.hasUnscannedBlocks()) await this.buildEmpty();
  }
  async getL1ToL2MessageMembershipWitness(
    block: Arg<NodeWorldStateQueries, 'getL1ToL2MessageMembershipWitness', 0>,
    message: Arg<NodeWorldStateQueries, 'getL1ToL2MessageMembershipWitness', 1>,
  ) {
    await this.absorbL1Messages();
    return this.worldStateQueries.getL1ToL2MessageMembershipWitness(block, message);
  }
  async getL1ToL2MessageIndex(message: Arg<NodeWorldStateQueries, 'getL1ToL2MessageIndex', 0>) {
    await this.absorbL1Messages();
    return this.worldStateQueries.getL1ToL2MessageIndex(message);
  }
  getL2ToL1MembershipWitness(
    txHash: Arg<NodeWorldStateQueries, 'getL2ToL1MembershipWitness', 0>,
    message: Arg<NodeWorldStateQueries, 'getL2ToL1MembershipWitness', 1>,
    index: Arg<NodeWorldStateQueries, 'getL2ToL1MembershipWitness', 2>,
  ) {
    return this.worldStateQueries.getL2ToL1MembershipWitness(txHash, message, index);
  }
  getNullifierMembershipWitness(
    block: Arg<NodeWorldStateQueries, 'getNullifierMembershipWitness', 0>,
    nullifier: Arg<NodeWorldStateQueries, 'getNullifierMembershipWitness', 1>,
  ) {
    return this.worldStateQueries.getNullifierMembershipWitness(block, nullifier);
  }
  getLowNullifierMembershipWitness(
    block: Arg<NodeWorldStateQueries, 'getLowNullifierMembershipWitness', 0>,
    nullifier: Arg<NodeWorldStateQueries, 'getLowNullifierMembershipWitness', 1>,
  ) {
    return this.worldStateQueries.getLowNullifierMembershipWitness(block, nullifier);
  }
  getPublicDataWitness(
    block: Arg<NodeWorldStateQueries, 'getPublicDataWitness', 0>,
    leafSlot: Arg<NodeWorldStateQueries, 'getPublicDataWitness', 1>,
  ) {
    return this.worldStateQueries.getPublicDataWitness(block, leafSlot);
  }
  getPublicStorageAt(
    block: Arg<NodeWorldStateQueries, 'getPublicStorageAt', 0>,
    contract: Arg<NodeWorldStateQueries, 'getPublicStorageAt', 1>,
    slot: Arg<NodeWorldStateQueries, 'getPublicStorageAt', 2>,
  ) {
    return this.worldStateQueries.getPublicStorageAt(block, contract, slot);
  }
}

/** `funded`: accounts that genesis funds with fee juice, besides the initial test accounts and the sponsored FPC. */
export async function createLightNode(
  l1?: LightL1,
  restore?: { dir: string; state: LightNodeState },
  funded: AztecAddress[] = [],
): Promise<LightNode> {
  const timings: Record<string, number> = {};
  let t = performance.now();
  const lap = (k: string) => {
    const n = performance.now();
    timings[k] = Math.round(n - t);
    t = n;
  };
  const { genesis, genesisArchiveRoot } = await getGenesisValues([
    ...(await getInitialTestAccountsData()).map(a => a.address),
    await getSponsoredFPCAddress(),
    ...funded,
  ]);
  lap('genesis');
  const ws = restore
    ? await worldStateFrom(join(restore.dir, 'ws'), genesis)
    : await NativeWorldStateService.ephemeral(genesis);
  const avm = await AvmSimulatorPool.spawn({ wsdbIpcPath: ws.getIpcPath() });
  lap('worldState+avm');
  const initialHeader = ws.getInitialHeader();
  const initialBlockHash = await initialHeader.hash();
  const db = restore
    ? await cloneEphemeralStoreFrom(join(restore.dir, 'archiver', 'data.mdb'), 'light-node', undefined, 2)
    : await openEphemeralStore('light-node', undefined, 2);
  const stores = createArchiverDataStores(db, initialBlockHash);
  if (!restore) {
    await registerProtocolContracts(stores);
    await registerStandardContracts(stores);
  }
  const archiver = new LightArchiver(stores, L1_CONSTANTS, initialHeader, initialBlockHash, genesisArchiveRoot);
  if (l1)
    archiver.outboxTrees = new OutboxTreesResolver(
      l1.outbox,
      archiver,
      stores.db,
      () => Promise.resolve(BigInt(l1.chain.head.header.number)),
      L1_CONSTANTS.epochDuration,
    );
  if (l1)
    archiver.finality = {
      provenAt: new Map(),
      finalizedL1Block: () => l1.chain.taggedBlock('finalized'),
    };
  lap('archiver');
  const sync = new WorldStateSync(ws);
  const dateProvider = new DateProvider();
  let lastTimestamp = 0n;
  let inboxRollingHash = Fr.ZERO;
  let queue = Promise.resolve();

  // As the local network's automine: each block opens the next slot, so chain time runs a slot ahead per block.
  const nextTimestamp = (min = 0n) =>
    BigInt(
      Math.max(
        lastTimestamp ? Number(lastTimestamp) + L1_CONSTANTS.slotDuration : 0,
        Math.floor(Date.now() / 1000),
        Number(min),
      ),
    );
  const checkpointGlobals = (slotNumber: SlotNumber, timestamp: bigint) => ({
    chainId: new Fr(CHAIN_ID),
    version: new Fr(versionOf(l1)),
    slotNumber,
    timestamp,
    coinbase: EthAddress.ZERO,
    feeRecipient: AztecAddress.ZERO,
    gasFees: GAS_FEES,
  });
  /** The next block's globals, for public simulation and admission. */
  const nextGlobals = () => {
    const blockNumber = BlockNumber(sync.blockNumber + 1);
    return GlobalVariables.from({
      ...checkpointGlobals(SlotNumber(blockNumber), nextTimestamp()),
      blockNumber,
    });
  };

  const buildBlock = (txs: Tx[], minTimestamp?: bigint) =>
    span('node.buildBlock', () => buildBlockInner(txs, minTimestamp));
  async function buildBlockInner(txs: Tx[], minTimestamp?: bigint) {
    const blockNumber = BlockNumber(sync.blockNumber + 1);
    // Every message L1 has mined since the last block, as automine consumes them.
    const scan = l1 ? await span('l1.inboxScan', () => l1.newInboxMessages()) : undefined;
    // As on a chain that follows L1's slots, the block is no older than the L1 blocks whose messages it takes in. A
    // client that rebuilds the message tree from the Inbox's events reads the L1 blocks up to the block's timestamp.
    const l1Time = l1 ? l1.chain.head.header.timestamp : 0n;
    const timestamp = nextTimestamp(minTimestamp !== undefined && minTimestamp > l1Time ? minTimestamp : l1Time);
    const messages = scan?.messages ?? [];
    if (messages.length) await stores.messages.addL1ToL2Messages(messages);
    const leaves = messages.map(m => m.leaf);
    lastTimestamp = timestamp;
    const constants = checkpointGlobals(SlotNumber(blockNumber), timestamp);
    const globals = GlobalVariables.from({ ...constants, blockNumber });
    const fork = await ws.fork();
    try {
      const builder = LightweightCheckpointBuilder.startNewCheckpoint(
        CheckpointNumber.fromBlockNumber(blockNumber),
        constants,
        [],
        inboxRollingHash,
        fork,
      );
      // sealBlock expects the block's messages in the tree already, so the AVM reads the post-append tree.
      if (leaves.length) await fork.appendLeaves(MerkleTreeId.L1_TO_L2_MESSAGE_TREE, leaves);
      const contractsDB = new PublicContractsDB(archiver);
      const simulator = createPublicTxSimulatorForBlockBuilding(
        avm,
        globals,
        contractsDB,
        fork.getRevision().forkId,
        undefined as never,
      );
      const processor = new PublicProcessor(
        globals,
        new GuardedMerkleTreeOperations(fork),
        contractsDB,
        simulator,
        dateProvider,
        undefined,
        createLogger('light-node:processor'),
      );
      const [processed, failed] = await span('node.block.publicProcess', () => processor.process(txs, {}));
      if (failed.length) throw new Error(`light node: tx failed: ${failed.map(f => f.error.message).join('; ')}`);
      const { block, checkpoint } = await span('node.block.seal', async () => {
        const { block } = await builder.sealBlock(globals, processed, leaves);
        return {
          block,
          checkpoint: await completeCheckpointWithoutBlobs(builder as unknown as CheckpointBuilderState),
        };
      });
      const published = new L1PublishedData(
        BigInt(blockNumber),
        timestamp,
        `0x${blockNumber.toString(16).padStart(64, '0')}`,
      );
      await span('node.block.archiver', () =>
        archiver.addCheckpoints([
          new PublishedCheckpoint(checkpoint, published, [], CommitteeAttestationsAndSigners.packAttestations([])),
        ]),
      );
      await span('node.block.worldState', () => ws.handleL2BlockAndMessages(block, leaves));
      // Only now: a block that failed above leaves its messages to the next block's scan.
      if (scan) l1!.inboxScanned(scan.through);
      for (const effect of block.body.txEffects)
        for (const log of effect.privateLogs)
          if (log.fields.length) archiver.privateTags.add(log.fields[0]!.toString());
      inboxRollingHash = checkpoint.header.inboxRollingHash;
      // Every checkpoint is proposed and proven at once, and is its own epoch (epochDuration 1, slot = number).
      if (l1) {
        const outHash = computeEpochOutHash([[block.body.txEffects.map(tx => tx.l2ToL1Msgs)]]);
        await span('l1.settleCheckpoint', () =>
          l1.settleCheckpoint(
            BigInt(checkpoint.number),
            checkpoint.archive.root.toBigInt(),
            outHash.toBigInt(),
            Number(timestamp),
          ),
        );
      }
      if (l1) {
        await stores.blocks.setProvenCheckpointNumber(checkpoint.number);
        archiver.finality!.provenAt.set(checkpoint.number, Number(l1.chain.head.header.number));
      }
      sync.blockNumber = blockNumber;
    } finally {
      await fork.close();
    }
  }
  const enqueue = (txs: Tx[], minTimestamp?: bigint) => {
    const run = queue.then(() => buildBlock(txs, minTimestamp));
    // The tail only orders the blocks; each caller's promise carries its own block's failure.
    const settled = Promise.allSettled([run]);
    queue = settled.then(() => undefined);
    void settled.then(([built]) => {
      if (built.status === 'fulfilled') node.blockListeners.forEach(listener => listener());
    });
    return run;
  };

  async function unwindInner(to: BlockNumber, repool: (hashes: string[]) => void): Promise<void> {
    if (to >= sync.blockNumber) return;
    if (to < (await archiver.getL2Tips()).finalized.block.number)
      throw new Error(`light node: block ${to} is before the finalized block`);
    const [kept] = await stores.blocks.getRangeOfCheckpoints(CheckpointNumber(to), 1);
    if (!kept!.header.inboxRollingHash.equals(inboxRollingHash))
      throw new Error('light node: the blocks after the unwind took L1-to-L2 messages');
    const removed = await archiver.getBlocks({
      from: BlockNumber(to + 1),
      limit: sync.blockNumber - to,
    });
    repool(removed.flatMap(block => block.body.txEffects.map(effect => effect.txHash.toString())));
    await archiver.updater.removeCheckpointsAfter(CheckpointNumber(to));
    await archiver.updater.setProvenCheckpointNumber(CheckpointNumber(to));
    for (const checkpoint of [...(archiver.finality?.provenAt.keys() ?? [])])
      if (checkpoint > to) archiver.finality!.provenAt.delete(checkpoint);
    await ws.unwindBlocks(to);
    sync.blockNumber = to;
    // L1 forgets the checkpoints too: the rollup's tips go back to the kept one.
    await l1?.settleCheckpoint(BigInt(to), kept!.archive.root.toBigInt(), 0n, 0);
  }
  const node = new LightAztecNode(
    archiver,
    sync,
    avm,
    nextGlobals,
    tx => enqueue([tx]),
    min => enqueue([], min),
    (to, repool) => {
      const run = queue.then(() => unwindInner(to, repool));
      queue = Promise.allSettled([run]).then(() => undefined);
      return run;
    },
    l1,
  );
  if (restore) {
    const { state } = restore;
    sync.blockNumber = BlockNumber(state.blockNumber);
    lastTimestamp = BigInt(state.lastTimestamp);
    inboxRollingHash = Fr.fromString(state.inboxRollingHash);
    for (const [checkpoint, l1Block] of state.provenAt) archiver.finality?.provenAt.set(checkpoint, l1Block);
    for (const tag of state.privateTags) archiver.privateTags.add(tag);
  } else {
    // An empty first block, so every tip names a real block and checkpoint.
    await enqueue([]);
  }
  lap('block1');
  return {
    node,
    timings,
    async snapshot(dir) {
      await queue;
      await ws.backupTo(join(dir, 'ws'));
      await db.backupTo(join(dir, 'archiver'));
      return {
        blockNumber: sync.blockNumber,
        lastTimestamp: lastTimestamp.toString(),
        inboxRollingHash: inboxRollingHash.toString(),
        provenAt: [...(archiver.finality?.provenAt ?? [])],
        privateTags: [...archiver.privateTags],
      };
    },
    async stop() {
      await avm[Symbol.asyncDispose]();
      await ws.close();
      await db.close();
    },
  };
}
