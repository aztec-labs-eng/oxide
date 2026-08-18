import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { L1SignerSource, L1TxUtils, createL1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { AztecAsyncKVStore } from '@aztec/kv-store';
import { openTmpStore } from '@aztec/kv-store/lmdb-v2';
import { AztecNode } from '@aztec/stdlib/interfaces/server';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import { ProverClaimDiscoverer, ProverClaimPortalConfig } from '../prover_claim_lib/index.js';
import { Binding, L1_TRANSACTION_GAS_CAP } from '../types.js';
import { BatchPublisher } from './batch_publisher.js';
import * as config from './config.js';
import { FirstProverTracker, FirstProverTrackerOptions } from './first_prover_tracker.js';
import { ProverClaimBatchBuilder } from './prover_claim_batch_builder.js';
import { resolveStartBlock } from './start_block_resolver.js';
import { ProverClaimStore } from './store.js';

export type TrackerOptions = Pick<
  FirstProverTrackerOptions,
  'confirmations' | 'maxBlockRange' | 'pollIntervalMs' | 'fromBlock'
>;

export interface ProverClaimRewardCollectorCreateOptions {
  proverId: EthAddress;
  pool?: PoolContract;
  poolAddress?: EthAddress;
  l1Signer: L1SignerSource;
  node: AztecNode;
  portals: ProverClaimPortalConfig[];
  priceOracle: ChainlinkPriceOracle;
  /** Minimum batch profit in the oracle's common quote currency: a batch below it is not worth a tx.
   *  Defaults to PROVER_CLAIM__MIN_BATCH_PROFIT. */
  minBatchProfit?: bigint;
  batchGasLimit?: bigint;
  /** Gas price ceiling for claiming: the collector waits while the network price is above it. Defaults to
   *  PROVER_CLAIM__MAX_CLAIM_GAS_PRICE_WEI; pass a very large value to claim at any price. */
  maxClaimGasPriceWei?: bigint;
  /** How often the waiting collector re-reads the gas price. */
  gasPricePollIntervalMs?: number;
  /** Capture to start scanning from, overriding a persisted checkpoint. Must be one of the prover's own captures. */
  startCheckpoint?: CheckpointNumber;
  trackerOptions?: Partial<TrackerOptions>;
  store?: AztecAsyncKVStore;
  log?: Logger;
}

export interface ProverClaimRewardCollectorOptions extends ProverClaimRewardCollectorCreateOptions {
  pool: PoolContract;
  rollup: RollupContract;
  binding: Binding;
  l1TxUtils: L1TxUtils;
  store: AztecAsyncKVStore;
}

export class ProverClaimRewardCollector {
  private readonly tracker: FirstProverTracker;
  private readonly builder: ProverClaimBatchBuilder;
  private readonly publisher: BatchPublisher;
  private readonly log: Logger;

  constructor(options: ProverClaimRewardCollectorOptions) {
    this.log = options.log ?? createLogger('atlatl:prover-claim-collector');

    const discoverer = new ProverClaimDiscoverer({ binding: options.binding, portals: options.portals, log: this.log });

    this.publisher = new BatchPublisher({
      pool: options.pool,
      l1TxUtils: options.l1TxUtils,
      confirmations: options.trackerOptions?.confirmations ?? config.FIRST_PROVER_TRACKER__MIN_CONFIRMATIONS,
      log: this.log,
    });

    const store = new ProverClaimStore(options.store);

    this.builder = new ProverClaimBatchBuilder({
      pool: options.pool,
      portals: options.portals,
      priceOracle: options.priceOracle,
      getEffectiveGasPriceWei: () => options.pool.client.getGasPrice(),
      binding: options.binding,
      discoverer,
      publisher: this.publisher,
      store,
      senderAddress: options.l1TxUtils.getSenderAddress(),
      minBatchProfit: options.minBatchProfit ?? config.PROVER_CLAIM__MIN_BATCH_PROFIT,
      batchGasLimit: options.batchGasLimit ?? L1_TRANSACTION_GAS_CAP,
      maxClaimGasPriceWei: options.maxClaimGasPriceWei ?? config.PROVER_CLAIM__MAX_CLAIM_GAS_PRICE_WEI,
      gasPricePollIntervalMs: options.gasPricePollIntervalMs,
      // A background persist failure is unrecoverable: stop so an un-persisted range re-emits on restart.
      onFatal: err => {
        this.log.error(`Prover claim checkpoint persist failed: ${err}`);
        void this.stop();
      },
      log: this.log,
    });

    this.tracker = new FirstProverTracker({
      fromBlock: 0n,
      confirmations: config.FIRST_PROVER_TRACKER__MIN_CONFIRMATIONS,
      maxBlockRange: config.FIRST_PROVER_TRACKER__MAX_BLOCK_RANGE,
      pollIntervalMs: config.FIRST_PROVER_TRACKER__POLL_INTERVAL_MS,
      ...options.trackerOptions,
      proverId: options.proverId,
      pool: options.pool,
      rollup: options.rollup,
      node: options.node,
      store,
      log: this.log,
    });
  }

  static async create(options: ProverClaimRewardCollectorCreateOptions): Promise<ProverClaimRewardCollector> {
    // TODO(benesjan): base defaults apply here, including `cancelTxOnTimeout: true`; align the config if this
    // collector ever runs inside the oxide-relayer, which never sends cancellations.
    const l1TxUtils = createL1TxUtils(options.l1Signer);
    const l1Client = l1TxUtils.client;

    const sender = l1TxUtils.getSenderAddress();
    if (!sender.equals(options.proverId)) {
      throw new Error(
        `Prover claim collector must sign with the prover's key: l1Signer is ${sender}, proverId is ${options.proverId}`,
      );
    }

    let pool = options.pool;
    if (!pool) {
      if (!options.poolAddress) {
        throw new Error('poolAddress is required when pool is not provided');
      }
      pool = new PoolContract(l1Client, options.poolAddress);
    }

    const rollup = new RollupContract(l1Client, await pool.rollup());
    const [rollupVersion, chainId, epochDuration] = await Promise.all([
      rollup.getVersion(),
      l1Client.getChainId(),
      rollup.getEpochDuration(),
    ]);
    const binding = {
      rollupVersion: new Fr(rollupVersion),
      chainId: new Fr(chainId),
      epochDuration,
    };

    const store = options.store ?? (await openTmpStore('atlatl-prover-claim-collector'));

    const trackerFromBlock =
      options.trackerOptions?.fromBlock ??
      (await resolveStartBlock({
        pool,
        store: new ProverClaimStore(store),
        proverId: options.proverId,
        startCheckpoint: options.startCheckpoint,
        log: options.log,
      }));
    const trackerOptions = {
      ...options.trackerOptions,
      fromBlock: trackerFromBlock,
    };

    return new ProverClaimRewardCollector({ ...options, pool, rollup, binding, l1TxUtils, store, trackerOptions });
  }

  async start(): Promise<void> {
    this.log.info('Starting prover claim collector');
    this.publisher.start();
    await this.tracker.start({
      onRange: range => this.builder.onRange(range),
    });
  }

  async stop(): Promise<void> {
    await this.tracker.stop();
    await this.publisher.stop();
    await this.builder.stop();
  }
}
