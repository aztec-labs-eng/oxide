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

import { PriceOracle } from '@atlatl/atlatl-js/price_oracle/index.js';
import { ClaimPolicy, SubsidyModel } from '@atlatl/atlatl-js/prover_claim_lib/index.js';
import { ProverClaimRewardCollector, TrackerOptions } from '@atlatl/atlatl-js/prover_claim_reward_collector/index.js';

import { WithdrawalSubsidyModel } from '../subsidy_managers/index.js';
import { ProverClaimAdaptor } from './adaptor.js';
import { createClaimPortalConfig } from './portal_config.js';

export interface OxideProverClaimRewardCollectorConfig {
  /** Address whose recorded first-prover captures are claimed, and the rewards recipient. */
  proverId: EthAddress;
  poolAddress: EthAddress;
  portalAddresses: EthAddress[];
  /** WithdrawalSubsidyManager the Pool calls at settlement, shared across the portals. */
  subsidyManagerAddress: EthAddress;
  /** Subsidy economics the estimator prices prover claims against, shared across the portals. */
  subsidyModel: SubsidyModel;
  l1Signer: L1SignerSource;
  nodeUrl: string;
  /** TEE signer used to co-sign the withdrawal finalization embedded in each claim. */
  signer: TeeSigner;
  priceOracle: PriceOracle;
  /** Per-portal claim thresholds, aligned with `portalAddresses`. */
  claimPolicies?: Partial<ClaimPolicy>[];
  batchGasLimit?: bigint;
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

  /**
   * Build a collector whose subsidy is priced by the deployed `WithdrawalSubsidyManager` at
   * `subsidyManagerAddress`.
   */
  static async createWithWithdrawalSubsidyManager(
    config: Omit<OxideProverClaimRewardCollectorConfig, 'subsidyModel'>,
  ): Promise<OxideProverClaimRewardCollector> {
    const l1Client = createL1TxUtils(config.l1Signer).client;
    const subsidyModel = await WithdrawalSubsidyModel.create(
      l1Client,
      config.subsidyManagerAddress,
      'prover',
      config.proverId,
    );
    return this.create({ ...config, subsidyModel });
  }

  static async create(config: OxideProverClaimRewardCollectorConfig): Promise<OxideProverClaimRewardCollector> {
    const l1Client = createL1TxUtils(config.l1Signer).client;
    const node = createAztecNodeClient(config.nodeUrl);
    const pool = new PoolContract(l1Client, config.poolAddress);
    const rollup = new RollupContract(l1Client, await pool.rollup());

    const portals = await Promise.all(
      config.portalAddresses.map((address, i) => {
        const portal = new OxidePortalContract(l1Client, address);
        return createClaimPortalConfig({
          portal,
          subsidyManager: config.subsidyManagerAddress,
          subsidyModel: config.subsidyModel,
          policy: config.claimPolicies?.[i],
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
      batchGasLimit: config.batchGasLimit,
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
