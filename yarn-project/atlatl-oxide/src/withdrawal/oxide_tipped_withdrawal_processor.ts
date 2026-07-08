import { RollupContract } from '@aztec/ethereum/contracts';
import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BatchingPolicy,
  CachedUnitPriceOracleOptions,
  PoolGasModel,
  PortalAdaptor,
  PortalConfig,
  PortalContext,
  PriceOracle,
  ProfitManagerOptions,
  TransactionPolicy,
  TxSourceOptions,
  WithdrawalProcessor,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

import { PredicateScreener, PredicateScreenerConfig } from '../sanctions/predicate_screener.js';
import { WithdrawalAdaptor } from './adaptor.js';
import { gasModel } from './gas_model.js';
import { SanctionsFilteringAdaptor } from './sanctions_filtering_adaptor.js';

export interface OxideTippedWithdrawalProcessorConfig {
  node: AztecNode;
  poolAddress: EthAddress;
  portalAddress: EthAddress;
  subsidyManagerAddress: EthAddress;
  teeSigner: TeeSigner;
  l1TxUtils: L1TxUtils;
  priceOracle: PriceOracle;
  priceOracleOptions?: Partial<CachedUnitPriceOracleOptions>;
  batchingPolicy?: Partial<BatchingPolicy>;
  transactionPolicy?: Partial<TransactionPolicy>;
  poolGasModel?: Partial<PoolGasModel>;
  txSourceOptions?: TxSourceOptions;
  profitManagerOptions?: ProfitManagerOptions;
  // When set, withdrawals to recipients failing the Predicate managed policy are screened out before batching.
  sanctionsScreening?: PredicateScreenerConfig;
  onError?: (error: unknown) => void | Promise<void>;
}

export class OxideTippedWithdrawalProcessor {
  private constructor(readonly processor: WithdrawalProcessor) {}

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

    let adaptor: PortalAdaptor = new WithdrawalAdaptor(config.node, portalContract, rollup, config.teeSigner);
    if (config.sanctionsScreening) {
      const screener = new PredicateScreener(config.sanctionsScreening);
      adaptor = new SanctionsFilteringAdaptor(adaptor, address => screener.isCompliant(address));
    }

    const portalConfig: PortalConfig = {
      context,
      adaptor,
      gasModel,
      policy: config.batchingPolicy,
    };

    const processor = await WithdrawalProcessor.create({
      node: config.node,
      poolAddress: config.poolAddress,
      portals: [portalConfig],
      l1TxUtils: config.l1TxUtils,
      priceOracle: config.priceOracle,
      priceOracleOptions: config.priceOracleOptions,
      transactionPolicy: config.transactionPolicy,
      poolGasModel: config.poolGasModel,
      txSourceOptions: config.txSourceOptions,
      profitManagerOptions: config.profitManagerOptions,
      onError: config.onError,
    });
    return new OxideTippedWithdrawalProcessor(processor);
  }

  start(): Promise<void> {
    return this.processor.start();
  }

  stop(): Promise<void> {
    return this.processor.stop();
  }
}
