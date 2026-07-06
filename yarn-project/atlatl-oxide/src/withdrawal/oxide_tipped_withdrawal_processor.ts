import { RollupContract } from '@aztec/ethereum/contracts';
import { L1SignerSource, resolveSignerSource } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BatchingPolicy,
  CachedUnitPriceOracleOptions,
  PoolGasModel,
  PortalConfig,
  PortalContext,
  PriceOracle,
  ProfitManagerOptions,
  TransactionPolicy,
  TxSourceOptions,
  WithdrawalProcessor,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

import { WithdrawalAdaptor } from './adaptor.js';
import { gasModel } from './gas_model.js';

export interface OxideTippedWithdrawalProcessorConfig {
  node: AztecNode;
  poolAddress: EthAddress;
  portalAddress: EthAddress;
  subsidyManagerAddress: EthAddress;
  teeSigner: TeeSigner;
  l1Signer: L1SignerSource;
  priceOracle: PriceOracle;
  priceOracleOptions?: Partial<CachedUnitPriceOracleOptions>;
  batchingPolicy?: Partial<BatchingPolicy>;
  transactionPolicy?: Partial<TransactionPolicy>;
  poolGasModel?: Partial<PoolGasModel>;
  txSourceOptions?: TxSourceOptions;
  profitManagerOptions?: ProfitManagerOptions;
  onError?: (error: unknown) => void | Promise<void>;
}

export class OxideTippedWithdrawalProcessor {
  private constructor(readonly processor: WithdrawalProcessor) {}

  static async create(config: OxideTippedWithdrawalProcessorConfig): Promise<OxideTippedWithdrawalProcessor> {
    const { client } = resolveSignerSource(config.l1Signer);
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

    const adaptor = new WithdrawalAdaptor(config.node, portalContract, rollup, config.teeSigner);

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
      l1Signer: config.l1Signer,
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
