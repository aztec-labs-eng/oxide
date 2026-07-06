import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { L1SignerSource, createL1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger } from '@aztec/foundation/log';
import { AztecAsyncKVStore } from '@aztec/kv-store';
import { createAztecNodeClient } from '@aztec/stdlib/interfaces/server';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import { PriceOracle } from '@atlatl/atlatl-js/price_oracle/index.js';
import { ClaimPolicy, ProverPoolGasModel } from '@atlatl/atlatl-js/prover_claim_lib/index.js';
import { ProverClaimRewardCollector, TrackerOptions } from '@atlatl/atlatl-js/prover_claim_reward_collector/index.js';

import { createClaimPortalConfig } from './portal_config.js';

export interface OxideProverClaimRewardCollectorConfig {
  /** Address whose recorded first-prover captures are claimed, and the rewards recipient. */
  proverId: EthAddress;
  poolAddress: EthAddress;
  portalAddresses: EthAddress[];
  /** SubsidyManager queried for prover subsidy, shared across the portals. */
  subsidyManagerAddress: EthAddress;
  l1Signer: L1SignerSource;
  nodeUrl: string;
  /** TEE signer used to co-sign the withdrawal finalization embedded in each claim. */
  signer: TeeSigner;
  priceOracle: PriceOracle;
  poolGasModel?: Partial<ProverPoolGasModel>;
  /** Per-portal claim thresholds, aligned with `portalAddresses`. */
  claimPolicies?: Partial<ClaimPolicy>[];
  batchGasLimit?: bigint;
  trackerOptions?: Partial<TrackerOptions>;
  store?: AztecAsyncKVStore;
  log?: Logger;
}

export class OxideProverClaimRewardCollector {
  private constructor(private readonly collector: ProverClaimRewardCollector) {}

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
          policy: config.claimPolicies?.[i],
          adaptorDeps: { node, portal, rollup, signer: config.signer },
        });
      }),
    );

    const collector = await ProverClaimRewardCollector.create({
      proverId: config.proverId,
      poolAddress: config.poolAddress,
      l1Signer: config.l1Signer,
      node,
      portals,
      priceOracle: config.priceOracle,
      poolGasModel: config.poolGasModel,
      batchGasLimit: config.batchGasLimit,
      trackerOptions: config.trackerOptions,
      store: config.store,
      log: config.log,
    });

    return new OxideProverClaimRewardCollector(collector);
  }

  async start(): Promise<void> {
    await this.collector.start();
  }

  async stop(): Promise<void> {
    await this.collector.stop();
  }
}
