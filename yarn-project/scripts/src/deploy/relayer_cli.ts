import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';

import { requireVersionLabel } from './cli_args.js';
import { preflight } from './preflight.js';
import { seedRelayer } from './seed_relayer.js';
import { run as relayerApply, preconditions as relayerPreconditions } from './steps/relayer.js';

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

async function apply(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = requireVersionLabel(parseStringFlag(argv, 'version') ?? '');
  if (!profileFor(env).requiresRelayer) {
    throw new Error(`'${env}' runs no first-party relayer — nothing to apply.`);
  }
  log(`\noxide relayer apply: env=${env} version=${version}`);
  const opts = { env, version, force: argv.includes('--force'), plan: argv.includes('--plan') };
  await preflight([{ step: 'relayer', preconditions: relayerPreconditions(opts) }], ['relayer'], {
    plan: opts.plan,
    log,
  });
  await relayerApply(opts);
}

export const verbs = { apply, seed: seedRelayer };
