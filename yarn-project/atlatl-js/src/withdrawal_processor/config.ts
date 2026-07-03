import { L1_TRANSACTION_GAS_CAP } from '../types.js';

export {
  PRICE_ORACLE__GAS_COST_TTL_MS,
  PRICE_ORACLE__NATIVE_TOKEN_PRICE_TTL_MS,
  PRICE_ORACLE__TOKEN_PRICE_TTL_MS,
} from '../price_oracle/config.js';

export const TRANSACTION_POLICY__ALLOW_SKIP = true;
export const TRANSACTION_POLICY__MAX_BATCH_GAS = L1_TRANSACTION_GAS_CAP;

export const BATCHING_POLICY__MIN_PROCESSOR_REWARD = 0n;
export const BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT = 0n;
export const BATCHING_POLICY__MIN_WITHDRAWAL_PROFIT_MARGIN_BPS = 0n;
export const BATCHING_POLICY__MIN_BATCH_PROFIT = 0n;
export const BATCHING_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS = 0n;
export const BATCHING_POLICY__ALLOW_UNPROFITABLE = false;

export const PROFIT_MANAGER__POLLING_INTERVAL_MS = 5_000;

export const TX_SOURCE__POLLING_INTERVAL_MS = 1_000;

// Per-withdrawal slope measured in l1-contracts/test/periphery/Pool.gas.t.sol.
// Base is set higher than the foundry measurement to cover cold-access overhead seen in e2e_atlatl_oxide_processor
// (adds ~18k to match steady-state observed gas).
export const POOL_GAS_MODEL__BASE_BATCH_GAS = 47_000n;
export const POOL_GAS_MODEL__PER_WITHDRAWAL_GAS = 4_500n; // Measured: 4_262
export const POOL_GAS_MODEL__BASE_BATCH_GAS_ALLOWING_SKIP = 47_000n;
export const POOL_GAS_MODEL__PER_WITHDRAWAL_GAS_ALLOWING_SKIP = 4_800n; // Measured: 4_600
