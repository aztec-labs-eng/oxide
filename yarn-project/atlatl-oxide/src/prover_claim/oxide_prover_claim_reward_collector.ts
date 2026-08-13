import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { L1SignerSource, createL1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger } from '@aztec/foundation/log';
import { AztecAsyncKVStore } from '@aztec/kv-store';
import { createAztecNodeClient } from '@aztec/stdlib/interfaces/server';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import { ProverClaimRewardCollector, TrackerOptions } from '@atlatl/atlatl-js/prover_claim_reward_collector/index.js';

import { ProverClaimAdaptor } from './adaptor.js';
import { createClaimPortalConfig } from './portal_config.js';

export interface OxideProverClaimRewardCollectorConfig {
  /** Address whose recorded first-prover captures are claimed, and the rewards recipient. */
  proverId: EthAddress;
  poolAddress: EthAddress;
  portalAddresses: EthAddress[];
  /** WithdrawalSubsidyManager the Pool calls at settlement, one per portal, aligned with `portalAddresses`. */
  subsidyManagerAddresses: EthAddress[];
  l1Signer: L1SignerSource;
  nodeUrl: string;
  /** TEE signer used to co-sign the withdrawal finalization embedded in each claim. */
  signer: TeeSigner;
  priceOracle: ChainlinkPriceOracle;
  /** Minimum batch profit in the oracle's common quote currency: a batch below it is not worth a tx. */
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

export class OxideProverClaimRewardCollector {
  private constructor(
    private readonly collector: ProverClaimRewardCollector,
    private readonly adaptors: ProverClaimAdaptor[],
  ) {}

  static async create(config: OxideProverClaimRewardCollectorConfig): Promise<OxideProverClaimRewardCollector> {
    if (config.subsidyManagerAddresses.length !== config.portalAddresses.length) {
      throw new Error('subsidyManagerAddresses must align with portalAddresses');
    }
    const l1Client = createL1TxUtils(config.l1Signer).client;
    const node = createAztecNodeClient(config.nodeUrl);
    const pool = new PoolContract(l1Client, config.poolAddress);
    const rollup = new RollupContract(l1Client, await pool.rollup());

    const portals = await Promise.all(
      config.portalAddresses.map((address, i) => {
        const portal = new OxidePortalContract(l1Client, address);
        return createClaimPortalConfig({
          portal,
          subsidyManager: config.subsidyManagerAddresses[i],
          adaptorDeps: { node, portal, rollup, signer: config.signer },
        });
      }),
    );
    const adaptors = portals.map(b => b.adaptor);

    const collector = await ProverClaimRewardCollector.create({
      proverId: config.proverId,
      poolAddress: config.poolAddress,
      l1Signer: config.l1Signer,
      node,
      portals,
      priceOracle: config.priceOracle,
      minBatchProfit: config.minBatchProfit,
      batchGasLimit: config.batchGasLimit,
      maxClaimGasPriceWei: config.maxClaimGasPriceWei,
      gasPricePollIntervalMs: config.gasPricePollIntervalMs,
      startCheckpoint: config.startCheckpoint,
      trackerOptions: config.trackerOptions,
      store: config.store,
      log: config.log,
    });

    return new OxideProverClaimRewardCollector(collector, adaptors);
  }

  async start(): Promise<void> {
    await this.collector.start();
  }

  async stop(): Promise<void> {
    this.adaptors.forEach(adaptor => adaptor.stop());
    await this.collector.stop();
  }
}
