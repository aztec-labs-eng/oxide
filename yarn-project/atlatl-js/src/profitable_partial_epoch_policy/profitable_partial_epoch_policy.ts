import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { ViemClient } from '@aztec/ethereum/types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { ProverClaimDiscoverer } from '../prover_claim_lib/prover_claim_discoverer.js';
import { Binding, L1_TRANSACTION_GAS_CAP } from '../types.js';
import * as config from './config.js';
import { EpochProfitTracker } from './epoch_profit_tracker.js';
import {
  CachedUnitPriceOracle,
  CachedUnitPriceOracleOptions,
  EarlySubmitPolicy,
  PartialProofDecision,
  PartialProofPolicy,
  PartialProofPolicyInput,
  PriceOracle,
  ProverPoolGasModel,
  ProverPortalConfig,
} from './types.js';

export interface ProfitablePartialEpochPolicyCreateOptions {
  pool?: PoolContract;
  poolAddress?: EthAddress;
  portals: ProverPortalConfig[];
  priceOracle: PriceOracle;
  priceOracleOptions?: Partial<CachedUnitPriceOracleOptions>;
  l1Client?: ViemClient;
  poolGasModel?: Partial<ProverPoolGasModel>;
  batchGasLimit?: bigint;
  earlySubmitPolicy?: Partial<EarlySubmitPolicy>;
  rollupSubmitEpochProofGas?: bigint;
}

export interface ProfitablePartialEpochPolicyOptions extends Omit<
  ProfitablePartialEpochPolicyCreateOptions,
  'l1Client' | 'poolAddress'
> {
  binding: Binding;
  pool: PoolContract;
  rollup: RollupContract;
}

/**
 * Partial-proof policy that submits a proof for an epoch's canonical prefix only when proving it and
 * claiming its prover-tipped messages is profitable.
 */
export class ProfitablePartialEpochPolicy implements PartialProofPolicy {
  readonly tracker: EpochProfitTracker;

  constructor(options: ProfitablePartialEpochPolicyOptions) {
    const discoverer = new ProverClaimDiscoverer({ binding: options.binding, portals: options.portals });

    const priceOracle = new CachedUnitPriceOracle(options.priceOracle, {
      gasCostTtlMs: config.PRICE_ORACLE__GAS_COST_TTL_MS,
      nativeTokenPriceTtlMs: config.PRICE_ORACLE__NATIVE_TOKEN_PRICE_TTL_MS,
      tokenPriceTtlMs: config.PRICE_ORACLE__TOKEN_PRICE_TTL_MS,
      ...options.priceOracleOptions,
    });

    this.tracker = new EpochProfitTracker({
      discoverer,
      pool: options.pool,
      rollup: options.rollup,
      portals: options.portals,
      priceOracle,
      l1Client: options.pool.client,
      defaultClaimPolicy: {
        minClaimProfit: config.CLAIM_POLICY__MIN_CLAIM_PROFIT,
        minClaimProfitMarginBps: config.CLAIM_POLICY__MIN_CLAIM_PROFIT_MARGIN_BPS,
        minBatchProfit: config.CLAIM_POLICY__MIN_BATCH_PROFIT,
        minBatchProfitMarginBps: config.CLAIM_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS,
        minProverReward: config.CLAIM_POLICY__MIN_PROVER_REWARD,
      },
      poolGasModel: {
        baseBatchGas: config.POOL_GAS_MODEL__BASE_BATCH_GAS,
        perClaimGas: config.POOL_GAS_MODEL__PER_CLAIM_GAS,
        ...options.poolGasModel,
      },
      batchGasLimit: options.batchGasLimit ?? L1_TRANSACTION_GAS_CAP,
      minEpochProfit: options.earlySubmitPolicy?.minEpochProfit ?? config.EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT,
      minEpochProfitMarginBps:
        options.earlySubmitPolicy?.minEpochProfitMarginBps ?? config.EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT_MARGIN_BPS,
      rollupSubmitEpochProofGas: options.rollupSubmitEpochProofGas ?? config.ROLLUP__SUBMIT_EPOCH_PROOF_GAS,
    });
  }

  static async create(options: ProfitablePartialEpochPolicyCreateOptions): Promise<ProfitablePartialEpochPolicy> {
    let pool = options.pool;
    if (!pool) {
      if (!options.l1Client) {
        throw new Error('l1Client is required when pool is not provided');
      }
      if (!options.poolAddress) {
        throw new Error('poolAddress is required when pool is not provided');
      }
      pool = new PoolContract(options.l1Client, options.poolAddress);
    }

    const l1Client = pool.client;
    const rollup = new RollupContract(l1Client, await pool.rollup());
    const [rollupVersion, chainId, epochDuration] = await Promise.all([
      rollup.getVersion(),
      l1Client.getChainId(),
      rollup.getEpochDuration(),
    ]);
    const binding = {
      rollupVersion: new Fr(rollupVersion),
      chainId: new Fr(chainId),
      epochDuration,
    };

    return new ProfitablePartialEpochPolicy({
      ...options,
      pool,
      rollup,
      binding,
    });
  }

  async start(): Promise<void> {
    await this.tracker.start();
  }

  stop(): void {
    this.tracker.stop();
  }

  shouldSubmit(input: PartialProofPolicyInput): Promise<PartialProofDecision> {
    return this.tracker.evaluate(input.epoch, input.checkpoints);
  }

  handleReorg(): void {
    this.tracker.handleReorg();
  }
}
