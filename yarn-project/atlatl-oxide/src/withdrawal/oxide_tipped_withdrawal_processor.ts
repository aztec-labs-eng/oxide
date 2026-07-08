import { RollupContract } from '@aztec/ethereum/contracts';
import { L1SignerSource, resolveSignerSource } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { TEEPortalFixedProfitSubsidyManagerContract } from '@oxide/l1-contracts';
import { PoolContract } from '@oxide/l1-contracts/pool.js';
import { TEEPortalContract } from '@oxide/l1-contracts/tee_portal.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BatchingPolicy,
  CachedUnitPriceOracleOptions,
  PortalConfig,
  PortalContext,
  PriceOracle,
  ProfitManagerOptions,
  TransactionPolicy,
  TxSourceOptions,
  WithdrawalProcessor,
} from '@atlatl/atlatl-js/withdrawal_processor/index.js';

import { makeTeePortalGasModel } from '../portal_gas_model/index.js';
import { makeRecipientBalanceCache } from '../recipient_balance_cache.js';
import { readFixedProfitSubsidyModel } from '../subsidy_managers/index.js';
import { WithdrawalAdaptor } from './adaptor.js';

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
  txSourceOptions?: TxSourceOptions;
  profitManagerOptions?: ProfitManagerOptions;
  onError?: (error: unknown) => void | Promise<void>;
}

export class OxideTippedWithdrawalProcessor {
  private constructor(readonly processor: WithdrawalProcessor) {}

  static async create(config: OxideTippedWithdrawalProcessorConfig): Promise<OxideTippedWithdrawalProcessor> {
    const { client } = resolveSignerSource(config.l1Signer);
    const portalContract = new TEEPortalContract(client, config.portalAddress);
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

    // One recipient-balance cache shared by the portal gas model and the subsidy model, so each recipient is
    // read once per pass. The portal model resets it at each pass boundary.
    const manager = new TEEPortalFixedProfitSubsidyManagerContract(client, config.subsidyManagerAddress);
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
      portalGasModel: makeTeePortalGasModel('processor', { recipientBalances }),
      subsidyModel,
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
