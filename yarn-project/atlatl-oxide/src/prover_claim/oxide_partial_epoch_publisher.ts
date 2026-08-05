import { ViemClient } from '@aztec/ethereum/types';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createSafeJsonRpcClient } from '@aztec/foundation/json-rpc/client';
import { ProverNodeApiSchema, createAztecNodeClient } from '@aztec/stdlib/interfaces/server';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { EarlySubmitPolicy, TippedPartialEpochPolicy } from '@atlatl/atlatl-js/partial_epoch_policy/index.js';
import { PartialEpochPublisher } from '@atlatl/atlatl-js/partial_epoch_publisher/index.js';
import { SubsidyModel } from '@atlatl/atlatl-js/prover_claim_lib/index.js';

import { createAlignedWithdrawalSubsidyModels } from '../subsidy_managers/index.js';
import { ProverClaimDiscoveryAdaptor } from './adaptor.js';
import { createPortalConfig } from './portal_config.js';

export interface OxidePartialEpochPublisherConfig {
  nodeUrl: string;
  /** Full ProverNode RPC endpoint. Defaults to `${nodeUrl}/prover` for colocated test/dev nodes. */
  proverNodeUrl?: string;
  poolAddress: EthAddress;
  portalAddresses: EthAddress[];
  /** WithdrawalSubsidyManager the Pool calls at settlement, one per portal, aligned with `portalAddresses`. */
  subsidyManagerAddresses: EthAddress[];
  /** Address credited the prover reward. */
  rewardRecipient: EthAddress;
  /** Subsidy models, one per portal, aligned with `portalAddresses`; each validated against its portal. */
  subsidyModels: SubsidyModel[];
  l1Client: ViemClient;
  /** Static early-submit threshold: accrued prover tips at which the partial proof is published. */
  earlySubmitPolicy?: Partial<EarlySubmitPolicy>;
  fromBlock?: BlockNumber;
  pollingIntervalMS?: number;
  onError?: (error: unknown) => void | Promise<void>;
}

/**
 * Publishes a partial epoch proof once the epoch's accrued prover tips reach the operator's static
 * threshold. Prover rails submit directly — `msg.sender` is protocol-relevant for first-prover capture — so
 * the payment guarantee comes from the Pool's on-chain reward floors, not the executor wrapper.
 */
export class OxidePartialEpochPublisher {
  private constructor(
    readonly policy: TippedPartialEpochPolicy,
    readonly publisher: PartialEpochPublisher,
    private readonly adaptors: ProverClaimDiscoveryAdaptor[],
  ) {}

  /**
   * Build a publisher whose portals are validated against the deployed `WithdrawalSubsidyManager`s at
   * `subsidyManagerAddresses`.
   */
  static async createWithWithdrawalSubsidyManager(
    config: Omit<OxidePartialEpochPublisherConfig, 'subsidyModels'>,
  ): Promise<OxidePartialEpochPublisher> {
    const subsidyModels = await createAlignedWithdrawalSubsidyModels(
      config.l1Client,
      config.portalAddresses,
      config.subsidyManagerAddresses,
      'prover',
      config.rewardRecipient,
    );
    return this.create({ ...config, subsidyModels });
  }

  static async create(config: OxidePartialEpochPublisherConfig): Promise<OxidePartialEpochPublisher> {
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
        }),
      ),
    );

    const policy = await TippedPartialEpochPolicy.create({
      poolAddress: config.poolAddress,
      l1Client: config.l1Client,
      portals,
      earlySubmitPolicy: config.earlySubmitPolicy,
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

    return new OxidePartialEpochPublisher(
      policy,
      publisher,
      portals.map(portal => portal.adaptor),
    );
  }

  async start(): Promise<void> {
    await this.publisher.start();
  }

  async stop(): Promise<void> {
    await this.publisher.stop();
    this.adaptors.forEach(adaptor => adaptor.stop());
  }
}
