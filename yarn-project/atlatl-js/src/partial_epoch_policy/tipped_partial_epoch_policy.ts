import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { ViemClient } from '@aztec/ethereum/types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { ProverClaimDiscoverer } from '../prover_claim_lib/prover_claim_discoverer.js';
import { Binding } from '../types.js';
import * as config from './config.js';
import { EpochTipTracker } from './epoch_tip_tracker.js';
import {
  EarlySubmitPolicy,
  PartialProofDecision,
  PartialProofPolicy,
  PartialProofPolicyInput,
  ProverPortalConfig,
} from './types.js';

export interface TippedPartialEpochPolicyCreateOptions {
  pool?: PoolContract;
  poolAddress?: EthAddress;
  portals: ProverPortalConfig[];
  l1Client?: ViemClient;
  earlySubmitPolicy?: Partial<EarlySubmitPolicy>;
}

export interface TippedPartialEpochPolicyOptions extends Omit<
  TippedPartialEpochPolicyCreateOptions,
  'l1Client' | 'poolAddress'
> {
  binding: Binding;
  pool: PoolContract;
}

/**
 * Partial-proof policy that submits a proof for an epoch's canonical prefix once the accrued uncovered prover
 * tips reach the operator's static reward threshold. The tips are enforced on-chain at claim time, so the
 * policy does no pricing.
 */
export class TippedPartialEpochPolicy implements PartialProofPolicy {
  readonly tracker: EpochTipTracker;

  constructor(options: TippedPartialEpochPolicyOptions) {
    const discoverer = new ProverClaimDiscoverer({ binding: options.binding, portals: options.portals });

    this.tracker = new EpochTipTracker({
      discoverer,
      pool: options.pool,
      minEpochReward: options.earlySubmitPolicy?.minEpochReward ?? config.EARLY_SUBMIT_POLICY__MIN_EPOCH_REWARD,
    });
  }

  static async create(options: TippedPartialEpochPolicyCreateOptions): Promise<TippedPartialEpochPolicy> {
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

    return new TippedPartialEpochPolicy({
      ...options,
      pool,
      binding,
    });
  }

  shouldSubmit(input: PartialProofPolicyInput): Promise<PartialProofDecision> {
    return this.tracker.evaluate(input.epoch, input.checkpoints);
  }
}
