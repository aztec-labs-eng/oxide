import { ViemClient } from '@aztec/ethereum/types';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createSafeJsonRpcClient } from '@aztec/foundation/json-rpc/client';
import { ProverNodeApiSchema, createAztecNodeClient } from '@aztec/stdlib/interfaces/server';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { PartialEpochPublisher } from '@atlatl/atlatl-js/partial_epoch_publisher/index.js';
import {
  CachedUnitPriceOracleOptions,
  ClaimPolicy,
  EarlySubmitPolicy,
  PriceOracle,
  ProfitablePartialEpochPolicy,
  ProverPoolGasModel,
} from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';

import { createPortalConfig } from './portal_config.js';

export interface ProfitablePartialEpochPublisherConfig {
  nodeUrl: string;
  /** Full ProverNode RPC endpoint. Defaults to `${nodeUrl}/prover` for colocated test/dev nodes. */
  proverNodeUrl?: string;
  poolAddress: EthAddress;
  portalAddresses: EthAddress[];
  /** SubsidyManager queried for prover subsidy, shared across the portals. */
  subsidyManagerAddress: EthAddress;
  l1Client: ViemClient;
  priceOracle: PriceOracle;
  priceOracleOptions?: Partial<CachedUnitPriceOracleOptions>;
  poolGasModel?: Partial<ProverPoolGasModel>;
  /** Epoch-level early-submit thresholds for the whole partial epoch. */
  earlySubmitPolicy?: Partial<EarlySubmitPolicy>;
  /** Per-portal claim thresholds, aligned with `portalAddresses`. */
  claimPolicies?: Partial<ClaimPolicy>[];
  rollupSubmitEpochProofGas?: bigint;
  fromBlock?: BlockNumber;
  pollingIntervalMS?: number;
  onError?: (error: unknown) => void | Promise<void>;
}

export class ProfitablePartialEpochPublisher {
  private constructor(
    readonly policy: ProfitablePartialEpochPolicy,
    readonly publisher: PartialEpochPublisher,
  ) {}

  static async create(config: ProfitablePartialEpochPublisherConfig): Promise<ProfitablePartialEpochPublisher> {
    const node = createAztecNodeClient(config.nodeUrl);
    const proverNode = createSafeJsonRpcClient(config.proverNodeUrl ?? `${config.nodeUrl}/prover`, ProverNodeApiSchema);

    const portals = await Promise.all(
      config.portalAddresses.map((address, i) =>
        createPortalConfig({
          portal: new OxidePortalContract(config.l1Client, address),
          subsidyManager: config.subsidyManagerAddress,
          policy: config.claimPolicies?.[i],
        }),
      ),
    );

    const policy = await ProfitablePartialEpochPolicy.create({
      poolAddress: config.poolAddress,
      l1Client: config.l1Client,
      portals,
      priceOracle: config.priceOracle,
      priceOracleOptions: config.priceOracleOptions,
      poolGasModel: config.poolGasModel,
      earlySubmitPolicy: config.earlySubmitPolicy,
      rollupSubmitEpochProofGas: config.rollupSubmitEpochProofGas,
    });

    const publisher = await PartialEpochPublisher.create({
      node,
      l1Client: config.l1Client,
      partialProofPolicy: policy,
      proverNode,
      fromBlock: config.fromBlock,
      pollingIntervalMS: config.pollingIntervalMS,
      onError: config.onError,
    });

    return new ProfitablePartialEpochPublisher(policy, publisher);
  }

  async start(): Promise<void> {
    await this.policy.start();
    await this.publisher.start();
  }

  async stop(): Promise<void> {
    await this.publisher.stop();
    this.policy.stop();
  }
}
