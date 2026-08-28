import { RollupContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import type { L1SubmissionBatcher } from '@atlatl/atlatl-js/l1_submission_batcher.js';
import type { RelayerL1TxUtils } from '@atlatl/atlatl-js/relayer_l1_tx_utils.js';
import {
  BatchingPolicy,
  JobBatchSubmitterOptions,
  PortalAdaptor,
  PortalConfig,
  PortalContext,
  TxSourceOptions,
  WithdrawalJobStore,
  WithdrawalProcessor,
  type WithdrawalProcessorCreateOptions,
  omitUndefined,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

import { PredicateScreener, PredicateScreenerConfig } from '../sanctions/predicate_screener.js';
import { SanctionsFilteringAdaptor } from './sanctions_filtering_adaptor.js';
import { WithdrawalAdaptor } from './withdrawal_adaptor.js';

export interface OxideTippedWithdrawalProcessorConfig {
  node: AztecNode;
  poolAddress: EthAddress;
  portalAddress: EthAddress;
  subsidyManagerAddress: EthAddress;
  // OperationExecutor batches are submitted through, so the realized reward is checked against minPayout on-chain.
  operationExecutor: EthAddress;
  teeSigner: TeeSigner;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  priceOracle: ChainlinkPriceOracle;
  batchingPolicy?: Partial<BatchingPolicy>;
  // Batch withdrawals even when the reward does not cover gas.
  allowUnprofitable: boolean;
  txSourceOptions?: TxSourceOptions;
  jobBatchSubmitterOptions?: JobBatchSubmitterOptions;
  // When set, withdrawals to recipients failing the Predicate managed policy are screened out before batching.
  sanctionsScreening?: PredicateScreenerConfig;
  // Times a job may be re-queued after a failed build or submission before it is dropped.
  maxRetries?: number;
  // How long a Portal whose proven set did not change is left alone after a declined evaluation.
  deferralBackoffMs?: number;
  // Build the persistent job store for a portal. Defaults to an in-memory store lost on restart.
  createStore?: (portal: PortalContext) => WithdrawalJobStore | Promise<WithdrawalJobStore>;
  onError?: (error: unknown) => void | Promise<void>;
  // Observability hook, invoked once per attempted batch after reconciliation.
  onBatchReconciled?: WithdrawalProcessorCreateOptions['onBatchReconciled'];
}

export class OxideTippedWithdrawalProcessor {
  private constructor(
    readonly processor: WithdrawalProcessor,
    private readonly withdrawalAdaptor: WithdrawalAdaptor,
  ) {}

  static async create(config: OxideTippedWithdrawalProcessorConfig): Promise<OxideTippedWithdrawalProcessor> {
    const client = config.l1TxUtils.client;
    const portalContract = new OxidePortalContract(client, config.portalAddress);
    const pool = new PoolContract(client, config.poolAddress);
    const rollup = new RollupContract(client, await pool.rollup());
    const [l2Portal, token] = await Promise.all([portalContract.getL2Portal(), portalContract.getUnderlying()]);
    const context: PortalContext = {
      l1Portal: config.portalAddress,
      l2Portal,
      token,
      subsidyManager: config.subsidyManagerAddress,
    };

    const withdrawalAdaptor = await WithdrawalAdaptor.create(config.node, portalContract, rollup, config.teeSigner);
    let adaptor: PortalAdaptor = withdrawalAdaptor;
    if (config.sanctionsScreening) {
      const screener = new PredicateScreener(config.sanctionsScreening);
      adaptor = new SanctionsFilteringAdaptor(adaptor, address => screener.isCompliant(address));
    }

    const portalConfig: PortalConfig = {
      context,
      adaptor,
      policy: omitUndefined(config.batchingPolicy ?? {}),
    };

    const processor = await WithdrawalProcessor.create({
      node: config.node,
      poolAddress: config.poolAddress,
      operationExecutor: config.operationExecutor,
      portals: [portalConfig],
      l1TxUtils: config.l1TxUtils,
      l1SubmissionBatcher: config.l1SubmissionBatcher,
      priceOracle: config.priceOracle,
      allowUnprofitable: config.allowUnprofitable,
      txSourceOptions: config.txSourceOptions,
      jobBatchSubmitterOptions: config.jobBatchSubmitterOptions,
      maxRetries: config.maxRetries,
      deferralBackoffMs: config.deferralBackoffMs,
      store: await config.createStore?.(context),
      onError: config.onError,
      onBatchReconciled: config.onBatchReconciled,
    });
    return new OxideTippedWithdrawalProcessor(processor, withdrawalAdaptor);
  }

  start(): Promise<void> {
    return this.processor.start();
  }

  async stop(): Promise<void> {
    this.withdrawalAdaptor.stop();
    await this.processor.stop();
  }
}
