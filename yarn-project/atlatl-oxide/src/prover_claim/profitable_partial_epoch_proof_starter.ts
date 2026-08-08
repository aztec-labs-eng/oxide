import { ViemClient } from '@aztec/ethereum/types';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createSafeJsonRpcClient } from '@aztec/foundation/json-rpc/client';
import { ProverNodeApiSchema, createAztecNodeClient } from '@aztec/stdlib/interfaces/server';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import { PartialEpochProofStarter } from '@atlatl/atlatl-js/partial_epoch_proof_starter/index.js';
import {
  ClaimPolicy,
  EarlySubmitPolicy,
  ProfitablePartialEpochPolicy,
} from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';
import { SubsidyModel } from '@atlatl/atlatl-js/prover_claim_lib/index.js';

import { createAlignedWithdrawalSubsidyModels } from '../subsidy_managers/index.js';
import { ProverClaimDiscoveryAdaptor } from './adaptor.js';
import { createPortalConfig } from './portal_config.js';

export interface ProfitablePartialEpochProofStarterConfig {
  nodeUrl: string;
  /** Full ProverNode RPC endpoint. Defaults to `${nodeUrl}/prover` for colocated test/dev nodes. */
  proverNodeUrl?: string;
  poolAddress: EthAddress;
  portalAddresses: EthAddress[];
  /** WithdrawalSubsidyManager the Pool calls at settlement, one per portal, aligned with `portalAddresses`. */
  subsidyManagerAddresses: EthAddress[];
  /** Address credited the prover reward. */
  rewardRecipient: EthAddress;
  /** Subsidy economics the estimator prices prover claims against, one per portal, aligned with `portalAddresses`. */
  subsidyModels: SubsidyModel[];
  l1Client: ViemClient;
  priceOracle: ChainlinkPriceOracle;
  /** The L1 gas price epoch profit is computed at. Defaults to the network price read from `l1Client`. */
  getGasPriceWei?: () => Promise<bigint>;
  /** Epoch-level early-submit thresholds for the whole partial epoch. */
  earlySubmitPolicy?: Partial<EarlySubmitPolicy>;
  /** Per-portal claim thresholds, aligned with `portalAddresses`. */
  claimPolicies?: Partial<ClaimPolicy>[];
  rollupSubmitEpochProofGas?: bigint;
  fromBlock?: BlockNumber;
  pollingIntervalMS?: number;
  onError?: (error: unknown) => void | Promise<void>;
}

export class ProfitablePartialEpochProofStarter {
  private constructor(
    readonly policy: ProfitablePartialEpochPolicy,
    readonly starter: PartialEpochProofStarter,
    private readonly adaptors: ProverClaimDiscoveryAdaptor[],
  ) {}

  /**
   * Build a starter whose subsidy is priced by the deployed `WithdrawalSubsidyManager`s at
   * `subsidyManagerAddresses`, each validated against its paired portal.
   */
  static async createWithWithdrawalSubsidyManager(
    config: Omit<ProfitablePartialEpochProofStarterConfig, 'subsidyModels'>,
  ): Promise<ProfitablePartialEpochProofStarter> {
    const subsidyModels = await createAlignedWithdrawalSubsidyModels(
      config.l1Client,
      config.portalAddresses,
      config.subsidyManagerAddresses,
      'prover',
      config.rewardRecipient,
    );
    return this.create({ ...config, subsidyModels });
  }

  static async create(config: ProfitablePartialEpochProofStarterConfig): Promise<ProfitablePartialEpochProofStarter> {
    if (
      config.subsidyManagerAddresses.length !== config.portalAddresses.length ||
      config.subsidyModels.length !== config.portalAddresses.length
    ) {
      throw new Error('subsidyManagerAddresses and subsidyModels must align with portalAddresses');
    }
    const node = createAztecNodeClient(config.nodeUrl);
    // Hosted prover nodes serve their API under the `prover` namespace (prover_getJobs), like the
    // node's `node_*`.
    const proverNode = createSafeJsonRpcClient(
      config.proverNodeUrl ?? `${config.nodeUrl}/prover`,
      ProverNodeApiSchema,
      {
        namespaceMethods: 'prover',
      },
    );

    const portals = await Promise.all(
      config.portalAddresses.map((address, i) =>
        createPortalConfig({
          portal: new OxidePortalContract(config.l1Client, address),
          subsidyManager: config.subsidyManagerAddresses[i],
          subsidyModel: config.subsidyModels[i],
          policy: config.claimPolicies?.[i],
        }),
      ),
    );

    const policy = await ProfitablePartialEpochPolicy.create({
      poolAddress: config.poolAddress,
      l1Client: config.l1Client,
      portals,
      priceOracle: config.priceOracle,
      getGasPriceWei: config.getGasPriceWei,
      earlySubmitPolicy: config.earlySubmitPolicy,
      rollupSubmitEpochProofGas: config.rollupSubmitEpochProofGas,
    });

    const starter = await PartialEpochProofStarter.create({
      node,
      l1Client: config.l1Client,
      partialProofPolicy: policy,
      proverNode,
      fromBlock: config.fromBlock,
      pollingIntervalMS: config.pollingIntervalMS,
      onError: config.onError,
    });

    return new ProfitablePartialEpochProofStarter(
      policy,
      starter,
      portals.map(portal => portal.adaptor),
    );
  }

  async start(): Promise<void> {
    await this.starter.start();
  }

  async stop(): Promise<void> {
    await this.starter.stop();
    this.adaptors.forEach(adaptor => adaptor.stop());
  }
}
