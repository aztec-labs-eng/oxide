import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';

import { runAsScript } from '../lib/entrypoint.js';
import { requireVersionLabel } from './cli_args.js';
import { fundFpc } from './steps/fund_fpc.js';

/**
 * Operations that belong to an environment rather than to one deployable, because they join two of them.
 * The protocol, relayer and resolver units each own one lifecycle and must not reach across; anything that
 * needs two units to be up at once lives here.
 *
 *   oxide env fund-fpc --env <name> --version v4 [--wait-minutes N] [--no-claim] [--plan]
 */

/** Covers a relayer poll cycle. The bounty ramps over 24h, so a deferred swap wants a longer `--wait-minutes`. */
const DEFAULT_WAIT_MINUTES = 10;

async function fundFpcCommand(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = requireVersionLabel(parseStringFlag(argv, 'version') ?? '');
  const raw = parseStringFlag(argv, 'wait-minutes');
  const waitMinutes = raw === undefined ? DEFAULT_WAIT_MINUTES : Number(raw);
  if (!Number.isInteger(waitMinutes) || waitMinutes < 0) {
    throw new Error(`--wait-minutes must be a non-negative integer (got '${raw}'). 0 skips the wait.`);
  }
  process.stderr.write(`\noxide env fund-fpc: env=${env} version=${version}\n`);
  await fundFpc({
    env,
    version,
    plan: argv.includes('--plan'),
    waitMinutes,
    noClaim: argv.includes('--no-claim'),
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  switch (command) {
    case 'fund-fpc':
      await fundFpcCommand(argv.slice(1));
      break;
    default:
      throw new Error(`unknown subcommand '${command ?? ''}' (one of: fund-fpc).`);
  }
}

runAsScript(import.meta.url, main);
