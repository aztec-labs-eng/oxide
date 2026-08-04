import { parseStringFlag } from '@oxide/deploy-lib/aws_env.js';

import { readFileSync } from 'node:fs';

/**
 * `--pricing-config` JSON fields → the env vars the deploy scripts read.
 *  `DeployWithdrawalSubsidyManager.s.sol` reads the withdrawal manager's economics: per-op profit targets +
 *  subsidy and gas-price caps. The `fixedProfit_<selector>` / `maxSubsidy_<selector>` / `minTip_<selector>`
 *  fields override the rail-wide values for one selector (named by the gas-model-file suffixes). An unset min
 *  tip defaults to the selector's resolved fixed profit — the farm-safe floor.
 *  `DeployOxide.s.sol` reads the `deposit_*` fields as the deposit subsidy manager's config; absent, they
 *  default to zero (a manager that pays no subsidy). Their farm-safety is guarded by DepositSubsidyFarmSafety.t.sol.
 */
/* eslint-disable camelcase -- per-selector keys follow the model file's `<field>_<selector>` convention */
export const PRICING_ENV: Record<string, string> = {
  deposit_approximateMinProfit: 'OXIDE_DEPOSIT_MIN_PROFIT',
  deposit_max: 'OXIDE_DEPOSIT_MAX',
  deposit_minFee: 'OXIDE_DEPOSIT_MIN_FEE',
  processorFixedProfit: 'OXIDE_PROCESSOR_FIXED_PROFIT',
  processorMaxSubsidy: 'OXIDE_PROCESSOR_MAX_SUBSIDY',
  proverFixedProfit: 'OXIDE_PROVER_FIXED_PROFIT',
  proverMaxSubsidy: 'OXIDE_PROVER_MAX_SUBSIDY',
  gasPriceCeilingWei: 'OXIDE_GAS_PRICE_CEILING_WEI',
  maxPriorityFeeWei: 'OXIDE_MAX_PRIORITY_FEE_WEI',
  fixedProfit_withdraw: 'OXIDE_FIXED_PROFIT_withdraw',
  maxSubsidy_withdraw: 'OXIDE_MAX_SUBSIDY_withdraw',
  fixedProfit_refundFrozenNotes: 'OXIDE_FIXED_PROFIT_refundFrozenNotes',
  maxSubsidy_refundFrozenNotes: 'OXIDE_MAX_SUBSIDY_refundFrozenNotes',
  fixedProfit_refundFrozenDeposit: 'OXIDE_FIXED_PROFIT_refundFrozenDeposit',
  maxSubsidy_refundFrozenDeposit: 'OXIDE_MAX_SUBSIDY_refundFrozenDeposit',
  fixedProfit_refundUnprocessedDeposit: 'OXIDE_FIXED_PROFIT_refundUnprocessedDeposit',
  maxSubsidy_refundUnprocessedDeposit: 'OXIDE_MAX_SUBSIDY_refundUnprocessedDeposit',
  fixedProfit_proverWithdraw: 'OXIDE_FIXED_PROFIT_proverWithdraw',
  maxSubsidy_proverWithdraw: 'OXIDE_MAX_SUBSIDY_proverWithdraw',
  minTip_withdraw: 'OXIDE_MIN_TIP_withdraw',
  minTip_refundFrozenNotes: 'OXIDE_MIN_TIP_refundFrozenNotes',
  minTip_refundFrozenDeposit: 'OXIDE_MIN_TIP_refundFrozenDeposit',
  minTip_refundUnprocessedDeposit: 'OXIDE_MIN_TIP_refundUnprocessedDeposit',
  minTip_proverWithdraw: 'OXIDE_MIN_TIP_proverWithdraw',
};
/* eslint-enable camelcase */

/**
 * Load the `--pricing-config <path>` JSON (or `fallbackPath` when the flag is absent) and translate it into
 * env overrides for the withdrawal deploy. Every field is optional — an omitted field falls back to the
 * deploy script's default. Values are decimal wei strings (JSON numbers would lose precision at 1e18-scale
 * rates), and unknown fields are rejected so a typo can't silently leave a default in place. Returns `{}`
 * when neither a flag nor a fallback is given.
 */
export function readPricingConfigEnv(argv: readonly string[], fallbackPath?: string): NodeJS.ProcessEnv {
  const configPath = parseStringFlag(argv, 'pricing-config') ?? fallbackPath;
  if (!configPath) {
    return {};
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(key in PRICING_ENV)) {
      throw new Error(
        `--pricing-config ${configPath}: unknown field '${key}' (allowed: ${Object.keys(PRICING_ENV).join(', ')})`,
      );
    }
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, envVar] of Object.entries(PRICING_ENV)) {
    const value = raw[key];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
      throw new Error(
        `--pricing-config ${configPath}: '${key}' must be a non-negative decimal wei string, got ${JSON.stringify(value)}`,
      );
    }
    env[envVar] = value;
  }
  return env;
}
