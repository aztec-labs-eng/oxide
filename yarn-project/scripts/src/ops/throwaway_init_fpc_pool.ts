import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';

import { requireVersionLabel } from '../deploy/cli_args.js';
import { ensureUniswapPool } from '../deploy/steps/uniswap_pool.js';
import { parseLiquidityTokens } from '../deploy/uniswap_pool_config.js';
import { runAsScript } from '../lib/entrypoint.js';

/** Backwards-compatible wrapper. New automation and operators use `oxide env uniswap-pool`. */
async function main(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  const version = requireVersionLabel(parseStringFlag(process.argv, 'version') ?? '');
  console.error('DEPRECATED: use `oxide env uniswap-pool`; forwarding to the supported operation.');
  await ensureUniswapPool({
    env,
    version,
    tokens: parseLiquidityTokens(parseStringFlag(process.argv, 'tokens')),
    plan: process.argv.includes('--plan'),
    yes: process.argv.includes('--yes'),
    poolManager: parseStringFlag(process.argv, 'pool-manager'),
    positionManager: parseStringFlag(process.argv, 'position-manager'),
    stateView: parseStringFlag(process.argv, 'state-view'),
  });
}

runAsScript(import.meta.url, main);
