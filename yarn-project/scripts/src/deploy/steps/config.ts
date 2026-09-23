import { parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';

import { readFileSync } from 'node:fs';

import type { WithdrawalPricing } from '../desired/l1_tuple.js';

export const PRICING_ENV: Record<keyof WithdrawalPricing, string> = {
  withdrawalSubsidyStartPriceWei: 'OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI',
  refundSubsidyStartPriceWei: 'OXIDE_REFUND_SUBSIDY_START_PRICE_WEI',
  maxSubsidyPerWithdrawal: 'OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL',
  maxSubsidyPerRefund: 'OXIDE_MAX_SUBSIDY_PER_REFUND',
  subsidyPerProverClaim: 'OXIDE_SUBSIDY_PER_PROVER_CLAIM',
};

/**
 * Load the `--pricing-config <path>` JSON (or `fallbackPath` when the flag is absent) and translate it into
 * env overrides for the withdrawal deploy. Every field is optional — an omitted field falls back to the
 * deploy script's default. Values are decimal wei strings (JSON numbers would lose precision at 1e18-scale
 * rates), and unknown fields are rejected so a typo can't silently leave a default in place. A key starting
 * with `_` is a comment and is ignored — JSON has no comment syntax and these files carry rules a later
 * tuning pass must not break. Returns `{}` when neither a flag nor a fallback is given.
 */
export function readPricingConfigEnv(argv: readonly string[], fallbackPath?: string): NodeJS.ProcessEnv {
  const configPath = parseStringFlag(argv, 'pricing-config') ?? fallbackPath;
  if (!configPath) {
    return {};
  }
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!key.startsWith('_') && !(key in PRICING_ENV)) {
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

/** The pricing the withdrawal subsidy is set to, from the env map `readPricingConfigEnv` builds; unset is zero. */
export function pricingFromEnv(env: NodeJS.ProcessEnv): WithdrawalPricing {
  const value = (field: keyof WithdrawalPricing): bigint => BigInt(env[PRICING_ENV[field]] ?? '0');
  return {
    withdrawalSubsidyStartPriceWei: value('withdrawalSubsidyStartPriceWei'),
    refundSubsidyStartPriceWei: value('refundSubsidyStartPriceWei'),
    maxSubsidyPerWithdrawal: value('maxSubsidyPerWithdrawal'),
    maxSubsidyPerRefund: value('maxSubsidyPerRefund'),
    subsidyPerProverClaim: value('subsidyPerProverClaim'),
  };
}
