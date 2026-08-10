import { RollupContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import { ChainlinkPriceOracle } from '@atlatl/atlatl-js/chainlink_price_oracle.js';
import type { QueuedL1TxUtils } from '@atlatl/atlatl-js/queued_l1_tx_utils.js';
import {
  BatchingPolicy,
  PortalAdaptor,
  PortalConfig,
  PortalContext,
  ProfitManagerOptions,
  TransactionPolicy,
  TxSourceOptions,
  WithdrawalJobStore,
  WithdrawalProcessor,
  omitUndefined,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

import { PredicateScreener, PredicateScreenerConfig } from '../sanctions/predicate_screener.js';
import { WithdrawalSubsidyModel } from '../subsidy_managers/index.js';
import { WithdrawalAdaptor } from './adaptor.js';
import { SanctionsFilteringAdaptor } from './sanctions_filtering_adaptor.js';

// Cap withdrawal batches at 100 items unless the operator overrides it. Under this policy every
// withdrawal is profitable, so without a cap the batcher would fill all available candidates, quote a batch
// that overshoots the tx gas cap, then trim and re-quote one item at a time until it fits — many wasted
// quotes. A fixed cap keeps the starting batch well inside the gas limit.
const DEFAULT_MAX_ITEMS_PER_BATCH = 100;

export interface OxideTippedWithdrawalProcessorConfig {
  node: AztecNode;
  poolAddress: EthAddress;
  portalAddress: EthAddress;
  subsidyManagerAddress: EthAddress;
  // OperationExecutor batches are submitted through, so the realized reward is checked against minPayout on-chain.
  operationExecutor: EthAddress;
  teeSigner: TeeSigner;
  l1TxUtils: QueuedL1TxUtils;
  priceOracle: ChainlinkPriceOracle;
  // The L1 gas price batch selection prices against. Defaults to the network price read from `l1TxUtils.client`.
  getGasPriceWei?: () => Promise<bigint>;
  batchingPolicy?: Partial<BatchingPolicy>;
  // Batch withdrawals even when the reward does not cover gas.
  allowUnprofitable?: boolean;
  transactionPolicy?: Partial<TransactionPolicy>;
  txSourceOptions?: TxSourceOptions;
  profitManagerOptions?: ProfitManagerOptions;
  // When set, withdrawals to recipients failing the Predicate managed policy are screened out before batching.
  sanctionsScreening?: PredicateScreenerConfig;
  // Times a job may be re-queued after a failed build or submission before it is dropped.
  maxRetries?: number;
  // How long an unprofitable batch is held out of re-pricing before the next selection attempt.
  deferralBackoffMs?: number;
  // Build the persistent job store for a portal. Defaults to an in-memory store lost on restart.
  createStore?: (portal: PortalContext) => WithdrawalJobStore | Promise<WithdrawalJobStore>;
  onError?: (error: unknown) => void | Promise<void>;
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

    // The submitter is credited the batch reward.
    const rewardRecipient = config.l1TxUtils.getSenderAddress();
    const subsidyModel = await WithdrawalSubsidyModel.create(
      client,
      config.subsidyManagerAddress,
      'processor',
      rewardRecipient,
    );

    const portalConfig: PortalConfig = {
      context,
      adaptor,
      subsidyModel,
      policy: { maxItemsPerBatch: DEFAULT_MAX_ITEMS_PER_BATCH, ...omitUndefined(config.batchingPolicy ?? {}) },
    };

    const processor = await WithdrawalProcessor.create({
      node: config.node,
      poolAddress: config.poolAddress,
      operationExecutor: config.operationExecutor,
      portals: [portalConfig],
      l1TxUtils: config.l1TxUtils,
      priceOracle: config.priceOracle,
      getGasPriceWei: config.getGasPriceWei,
      getMaxReimbursedPriorityFeeWei: () => subsidyModel.getMaxPriorityFeeWei(),
      allowUnprofitable: config.allowUnprofitable,
      transactionPolicy: config.transactionPolicy,
      txSourceOptions: config.txSourceOptions,
      profitManagerOptions: config.profitManagerOptions,
      maxRetries: config.maxRetries,
      deferralBackoffMs: config.deferralBackoffMs,
      store: await config.createStore?.(context),
      onError: config.onError,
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
