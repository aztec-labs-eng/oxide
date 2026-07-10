import { readFileSync } from 'node:fs';

import { parseStringFlag } from '../../lib/aws_env.js';

/**
 * `--pricing-config` JSON fields → the env vars `DeployOxideExitFixedProfitSubsidyManager.s.sol` reads.
 *  These are the fixed-profit manager's economics: per-op profit targets + subsidy and gas-price caps.
 */
export const PRICING_ENV: Record<string, string> = {
  processorFixedProfit: 'OXIDE_PROCESSOR_FIXED_PROFIT',
  processorMaxSubsidy: 'OXIDE_PROCESSOR_MAX_SUBSIDY',
  proverFixedProfit: 'OXIDE_PROVER_FIXED_PROFIT',
  proverMaxSubsidy: 'OXIDE_PROVER_MAX_SUBSIDY',
  gasPriceCeilingWei: 'OXIDE_GAS_PRICE_CEILING_WEI',
  maxPriorityFeeWei: 'OXIDE_MAX_PRIORITY_FEE_WEI',
};

/**
 * Load the `--pricing-config <path>` JSON (or `fallbackPath` when the flag is absent) and translate it into
 * env overrides for the fixed-profit deploy. Every field is optional — an omitted field falls back to the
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
