import { AztecAddress } from '@aztec/aztec.js/addresses';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import { L1ContractsNames } from '@aztec/ethereum/l1-contract-addresses';
import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { MembershipWitness, SiblingPath } from '@aztec/foundation/trees';
import {
  BlockHash,
  type BlockParameter,
  L2Block,
  type L2BlockTag,
  type L2TipId,
  type L2Tips,
} from '@aztec/stdlib/block';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import type { NodeInfo } from '@aztec/stdlib/contract';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import type {
  AztecNode,
  BlockIncludeOptions,
  BlockResponse,
  CheckpointIncludeOptions,
  CheckpointResponse,
} from '@aztec/stdlib/interfaces/client';
import type { LogCursor, LogResult, PublicLogsQuery } from '@aztec/stdlib/logs';
import type { L2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import { PublicDataWitness } from '@aztec/stdlib/trees';
import type { IndexedTxEffect, Tx, TxEffect, TxHash } from '@aztec/stdlib/tx';

export interface SimulatedChainOptions {
  blocksPerCheckpoint?: number;
  provenLagCheckpoints?: number;
  txsPerBlock?: number;
  l1ChainId?: number;
  rollupVersion?: number;
}

type ServedNodeMethods =
  | 'isReady'
  | 'getNodeInfo'
  | 'getBlockNumber'
  | 'getChainTips'
  | 'getBlock'
  | 'getBlockData'
  | 'getBlocks'
  | 'getCheckpoints'
  | 'getTxByHash'
  | 'getTxEffect'
  | 'getPublicLogsByTags'
  | 'getL2ToL1MembershipWitness'
  | 'getBlockHashMembershipWitness'
  | 'getPublicDataWitness';

interface StoredPublicLog {
  emitter: string;
  log: LogResult;
}

export class SimulatedChain implements Pick<AztecNode, ServedNodeMethods> {
  private readonly blocks: L2Block[];
  private readonly hashes: BlockHash[];
  private readonly checkpoints: Checkpoint[] = [];
  private readonly txs = new Map<string, Tx>();
  private readonly publicLogs = new Map<string, StoredPublicLog[]>();
  private readonly blocksPerCheckpoint: number;
  private readonly provenLagCheckpoints: number;
  private readonly checkpointAddedAt = new Map<number, number>();
  private readonly checkpointProvenAt = new Map<number, number>();
  lastLogAddedAt?: number;
  private readonly txsPerBlock: number;
  private readonly l1ChainId: number;
  private readonly rollupVersion: number;
  private highestServedBlock = 0;

  private constructor(options: SimulatedChainOptions, genesis: L2Block, genesisHash: BlockHash) {
    this.blocks = [genesis];
    this.hashes = [genesisHash];
    this.blocksPerCheckpoint = options.blocksPerCheckpoint ?? 1;
    this.provenLagCheckpoints = options.provenLagCheckpoints ?? 2;
    this.txsPerBlock = options.txsPerBlock ?? 1;
    this.l1ChainId = options.l1ChainId ?? 31337;
    this.rollupVersion = options.rollupVersion ?? 1;
  }

  static async create(options: SimulatedChainOptions = {}): Promise<SimulatedChain> {
    const genesis = await L2Block.random(BlockNumber.ZERO, { checkpointNumber: CheckpointNumber.ZERO, txsPerBlock: 0 });
    return new SimulatedChain(options, genesis, await genesis.hash());
  }

  get height(): number {
    return this.blocks.length - 1;
  }

  get servedTip(): number {
    return this.highestServedBlock;
  }

  async advance(blockCount: number, firstBlockTxEffects?: TxEffect[]): Promise<void> {
    if (blockCount % this.blocksPerCheckpoint !== 0) {
      throw new Error(`advance(${blockCount}) must be a multiple of blocksPerCheckpoint=${this.blocksPerCheckpoint}`);
    }
    for (let added = 0; added < blockCount; added += this.blocksPerCheckpoint) {
      const previous = this.blocks[this.blocks.length - 1];
      const generated = await Checkpoint.random(CheckpointNumber(this.checkpoints.length + 1), {
        numBlocks: this.blocksPerCheckpoint,
        startBlockNumber: this.height + 1,
        previousArchive: previous.archive,
        txsPerBlock: this.txsPerBlock,
      });
      if (added === 0 && firstBlockTxEffects) {
        generated.blocks[0].body.txEffects = firstBlockTxEffects;
      }
      const checkpoint = new Checkpoint(
        generated.blocks[generated.blocks.length - 1].archive,
        generated.header,
        generated.blocks,
        generated.number,
        generated.feeAssetPriceModifier,
      );
      this.checkpoints.push(checkpoint);
      for (const block of checkpoint.blocks) {
        this.blocks.push(block);
        this.hashes.push(await block.hash());
      }
      const now = Date.now();
      this.checkpointAddedAt.set(checkpoint.number, now);
      const proven = this.checkpoints.length - this.provenLagCheckpoints;
      if (proven > 0 && !this.checkpointProvenAt.has(proven)) {
        this.checkpointProvenAt.set(proven, now);
      }
    }
  }

  addedAt(checkpointNumber: number): number | undefined {
    return this.checkpointAddedAt.get(checkpointNumber);
  }

  provenAt(checkpointNumber: number): number | undefined {
    return this.checkpointProvenAt.get(checkpointNumber);
  }

  addTx(tx: Tx, txHash: TxHash): void {
    this.txs.set(txHash.toString(), tx);
  }

  addPublicLog(emitter: AztecAddress, tag: Fr, log: LogResult): void {
    this.lastLogAddedAt = Date.now();
    const key = tag.toString();
    this.publicLogs.set(key, [...(this.publicLogs.get(key) ?? []), { emitter: emitter.toString(), log }]);
  }

  blockAt(number: number): L2Block {
    return this.blocks[number];
  }

  checkpointAt(number: number): Checkpoint {
    return this.checkpoints[number - 1];
  }

  isReady(): Promise<boolean> {
    return Promise.resolve(true);
  }

  getNodeInfo(): Promise<NodeInfo> {
    const l1ContractAddresses = Object.fromEntries(L1ContractsNames.map(name => [name, EthAddress.ZERO]));
    return Promise.resolve({
      nodeVersion: 'simulated',
      l1ChainId: this.l1ChainId,
      rollupVersion: this.rollupVersion,
      enr: undefined,
      l1ContractAddresses: l1ContractAddresses as NodeInfo['l1ContractAddresses'],
      protocolContractAddresses: {
        classRegistry: AztecAddress.ZERO,
        feeJuice: AztecAddress.ZERO,
        instanceRegistry: AztecAddress.ZERO,
        multiCallEntrypoint: AztecAddress.ZERO,
      },
      realProofs: false,
      txsLimits: { gas: { daGas: 0, l2Gas: 0 } },
    });
  }

  getBlockNumber(tag?: L2BlockTag): Promise<BlockNumber> {
    return Promise.resolve(BlockNumber(this.blockNumberForTag(tag ?? 'proposed')));
  }

  getChainTips(): Promise<L2Tips> {
    const checkpointed = this.checkpoints.length;
    const proven = Math.max(0, checkpointed - this.provenLagCheckpoints);
    return Promise.resolve({
      proposed: { number: BlockNumber(this.height), hash: this.hashes[this.height].toString() },
      checkpointed: this.checkpointTip(checkpointed),
      proven: this.checkpointTip(proven),
      finalized: this.checkpointTip(proven),
    });
  }

  getBlock: AztecNode['getBlock'] = (param, options) => {
    const block = this.resolveBlock(param);
    return Promise.resolve(block && this.blockResponse(block, options)) as never;
  };

  getBlockData(param: BlockParameter) {
    const block = this.resolveBlock(param);
    if (!block) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      header: block.header,
      archive: block.archive,
      blockHash: this.hashes[block.number],
      checkpointNumber: block.checkpointNumber,
      indexWithinCheckpoint: block.indexWithinCheckpoint,
    });
  }

  getBlocks: AztecNode['getBlocks'] = (from, limit, options) => {
    const to = Math.min(this.height, from + limit - 1);
    const responses: BlockResponse[] = [];
    for (let number = from; number <= to; number++) {
      responses.push(this.blockResponse(this.blocks[number], options));
    }
    this.highestServedBlock = Math.max(this.highestServedBlock, to);
    return Promise.resolve(responses) as never;
  };

  getCheckpoints: AztecNode['getCheckpoints'] = (from, limit, options) => {
    const to = Math.min(this.checkpoints.length, from + limit - 1);
    const responses: CheckpointResponse[] = [];
    for (let number = from; number <= to; number++) {
      responses.push(this.checkpointResponse(this.checkpoints[number - 1], options));
    }
    return Promise.resolve(responses) as never;
  };

  getTxByHash(txHash: TxHash): Promise<Tx | undefined> {
    return Promise.resolve(this.txs.get(txHash.toString()));
  }

  getTxEffect(txHash: TxHash): Promise<IndexedTxEffect | undefined> {
    const located = this.locateTx(txHash);
    if (!located) {
      return Promise.resolve(undefined);
    }
    const { block, txIndexInBlock } = located;
    return Promise.resolve({
      data: block.body.txEffects[txIndexInBlock],
      l2BlockNumber: block.number,
      l2BlockHash: this.hashes[block.number],
      txIndexInBlock,
      slotNumber: this.checkpoints[block.checkpointNumber - 1].header.slotNumber,
    });
  }

  getPublicLogsByTags(query: PublicLogsQuery): Promise<LogResult[][]> {
    const fromBlock = query.fromBlock ?? 0;
    const toBlock = query.toBlock ?? this.height + 1;
    const limit = Math.min(query.limitPerTag ?? MAX_LOGS_PER_TAG, MAX_LOGS_PER_TAG);
    const emitter = query.contractAddress.toString();
    return Promise.resolve(
      query.tags.map(entry => {
        const tag = 'tag' in entry ? entry.tag : entry;
        const afterLog = 'tag' in entry ? entry.afterLog : undefined;
        return (this.publicLogs.get(tag.value.toString()) ?? [])
          .filter(stored => stored.emitter === emitter)
          .map(stored => stored.log)
          .filter(log => log.blockNumber >= fromBlock && log.blockNumber < toBlock)
          .filter(log => afterLog === undefined || cursorBefore(afterLog, log))
          .slice(0, limit);
      }),
    );
  }

  getL2ToL1MembershipWitness(txHash: TxHash): Promise<L2ToL1MembershipWitness | undefined> {
    const located = this.locateTx(txHash);
    if (!located) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      epochNumber: EpochNumber(1),
      numCheckpointsInEpoch: 1,
      root: Fr.random(),
      leafIndex: 0n,
      siblingPath: SiblingPath.random<number>(4),
    });
  }

  getBlockHashMembershipWitness(): Promise<MembershipWitness<typeof ARCHIVE_HEIGHT>> {
    return Promise.resolve(MembershipWitness.random(ARCHIVE_HEIGHT));
  }

  getPublicDataWitness(): Promise<PublicDataWitness> {
    return Promise.resolve(PublicDataWitness.random());
  }

  private locateTx(txHash: TxHash): { block: L2Block; txIndexInBlock: number } | undefined {
    for (const block of this.blocks) {
      const txIndexInBlock = block.body.txEffects.findIndex(effect => effect.txHash.equals(txHash));
      if (txIndexInBlock >= 0) {
        return { block, txIndexInBlock };
      }
    }
    return undefined;
  }

  private blockNumberForTag(tag: L2BlockTag | 'latest'): number {
    switch (tag) {
      case 'checkpointed':
        return this.checkpointTip(this.checkpoints.length).block.number;
      case 'proven':
      case 'finalized':
        return this.checkpointTip(Math.max(0, this.checkpoints.length - this.provenLagCheckpoints)).block.number;
      default:
        return this.height;
    }
  }

  private checkpointTip(checkpointNumber: number): L2TipId {
    if (checkpointNumber === 0) {
      return {
        block: { number: BlockNumber.ZERO, hash: this.hashes[0].toString() },
        checkpoint: { number: CheckpointNumber.ZERO, hash: Fr.ZERO.toString() },
      };
    }
    const checkpoint = this.checkpoints[checkpointNumber - 1];
    const last = checkpoint.blocks[checkpoint.blocks.length - 1];
    return {
      block: { number: last.number, hash: this.hashes[last.number].toString() },
      checkpoint: { number: checkpoint.number, hash: checkpoint.hash().toString() },
    };
  }

  private resolveBlock(param: BlockParameter): L2Block | undefined {
    if (typeof param === 'number') {
      return this.blocks[param];
    }
    if (typeof param === 'string') {
      return this.blocks[this.blockNumberForTag(param)];
    }
    if (param instanceof BlockHash) {
      return this.findByHash(param);
    }
    if ('number' in param) {
      return this.blocks[param.number];
    }
    if ('hash' in param) {
      return this.findByHash(param.hash);
    }
    if ('archive' in param) {
      return this.blocks.find(block => block.archive.root.equals(param.archive));
    }
    return this.blocks[this.blockNumberForTag(param.tag)];
  }

  private findByHash(hash: BlockHash): L2Block | undefined {
    const index = this.hashes.findIndex(candidate => candidate.equals(hash));
    return index >= 0 ? this.blocks[index] : undefined;
  }

  private blockResponse(block: L2Block, options?: BlockIncludeOptions): BlockResponse {
    const base = {
      header: block.header,
      archive: block.archive,
      hash: this.hashes[block.number],
      checkpointNumber: block.checkpointNumber,
      indexWithinCheckpoint: block.indexWithinCheckpoint,
      number: block.number,
    };
    return options?.includeTransactions ? { ...base, body: block.body } : base;
  }

  private checkpointResponse(checkpoint: Checkpoint, options?: CheckpointIncludeOptions): CheckpointResponse {
    const base = {
      number: checkpoint.number,
      header: checkpoint.header,
      archive: checkpoint.archive,
      checkpointOutHash: checkpoint.getCheckpointOutHash(),
      startBlock: checkpoint.blocks[0].number,
      blockCount: checkpoint.blocks.length,
      feeAssetPriceModifier: checkpoint.feeAssetPriceModifier,
    };
    if (!options?.includeBlocks) {
      return base;
    }
    return {
      ...base,
      blocks: checkpoint.blocks.map(block =>
        this.blockResponse(block, { includeTransactions: options.includeTransactions }),
      ),
    };
  }
}

function cursorBefore(cursor: LogCursor, log: LogResult): boolean {
  const cursorKey = [cursor.blockNumber, cursor.txIndexWithinBlock, cursor.logIndexWithinTx];
  const logKey = [log.blockNumber, log.txIndexWithinBlock, log.logIndexWithinTx];
  for (let i = 0; i < 3; i++) {
    if (cursorKey[i] !== logKey[i]) {
      return cursorKey[i] < logKey[i];
    }
  }
  return false;
}
