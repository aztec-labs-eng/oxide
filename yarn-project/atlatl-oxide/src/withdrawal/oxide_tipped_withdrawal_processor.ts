import { RollupContract } from '@aztec/ethereum/contracts';
import type { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalFixedProfitSubsidyManagerContract } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BatchingPolicy,
  CachedUnitPriceOracleOptions,
  PortalAdaptor,
  PortalConfig,
  PortalContext,
  PriceOracle,
  ProfitManagerOptions,
  TransactionPolicy,
  TxSourceOptions,
  WithdrawalProcessor,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

import { makeOxidePortalGasModel } from '../portal_gas_model/index.js';
import { makeRecipientBalanceCache } from '../recipient_balance_cache.js';
import { PredicateScreener, PredicateScreenerConfig } from '../sanctions/predicate_screener.js';
import { readFixedProfitSubsidyModel } from '../subsidy_managers/index.js';
import { WithdrawalAdaptor } from './adaptor.js';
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

    // One recipient-balance cache shared by the portal gas model and the subsidy model, so each recipient is
    // read once per pass. The portal model resets it at each pass boundary.
    const manager = new OxidePortalFixedProfitSubsidyManagerContract(client, config.subsidyManagerAddress);
    const recipientBalances = makeRecipientBalanceCache(recipient => manager.balanceOf(recipient));
    const subsidyModel = await readFixedProfitSubsidyModel(
      client,
      config.subsidyManagerAddress,
      'processor',
      {},
      recipient => recipientBalances.balanceOf(recipient),
    );

    const portalConfig: PortalConfig = {
      context,
      adaptor,
      portalGasModel: makeOxidePortalGasModel('processor', { recipientBalances }),
      subsidyModel,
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
