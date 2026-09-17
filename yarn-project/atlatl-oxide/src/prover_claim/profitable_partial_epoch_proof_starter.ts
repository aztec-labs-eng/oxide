import { ViemClient } from '@aztec/ethereum/types';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { createSafeJsonRpcClient } from '@aztec/foundation/json-rpc/client';
import { ProverNodeApiSchema } from '@aztec/stdlib/interfaces/server';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import { PartialEpochProofStarter } from '@atlatl/atlatl-js/partial_epoch_proof_starter/index.js';
import {
  EarlySubmitPolicy,
  ProfitablePartialEpochPolicy,
} from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';

import { ProverClaimDiscoveryAdaptor, WithdrawalsOf } from './adaptor.js';
import { createPortalConfig } from './portal_config.js';

export interface ProfitablePartialEpochProofStarterConfig {
  nodeUrl: string;
  nodeApiKey?: string;
  /** Full ProverNode RPC endpoint. Defaults to `${nodeUrl}/prover` for colocated test/dev nodes. */
  proverNodeUrl?: string;
  poolAddress: EthAddress;
  portalAddresses: EthAddress[];
  /** WithdrawalSubsidyManager the Pool calls at settlement, one per portal, aligned with `portalAddresses`.
   *  Also the source of the forward-looking flat prover subsidy quote. */
  subsidyManagerAddresses: EthAddress[];
  /** Address credited the prover reward. */
  rewardRecipient: EthAddress;
  /** How the starter re-finds a burn tx's withdrawals to price them; see {@link WithdrawalsOf}. */
  withdrawalsOf: WithdrawalsOf;
  l1Client: ViemClient;
  priceOracle: ChainlinkPriceOracle;
  /** Epoch-level early-submit thresholds for the whole partial epoch. */
  earlySubmitPolicy?: Partial<EarlySubmitPolicy>;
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

  static async create(config: ProfitablePartialEpochProofStarterConfig): Promise<ProfitablePartialEpochProofStarter> {
    if (config.subsidyManagerAddresses.length !== config.portalAddresses.length) {
      throw new Error('subsidyManagerAddresses must align with portalAddresses');
    }
    const node = createNodeClient({ url: config.nodeUrl, apiKey: config.nodeApiKey });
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
          withdrawalsOf: config.withdrawalsOf,
        }),
      ),
    );

    const policy = await ProfitablePartialEpochPolicy.create({
      poolAddress: config.poolAddress,
      l1Client: config.l1Client,
      portals,
      priceOracle: config.priceOracle,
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
