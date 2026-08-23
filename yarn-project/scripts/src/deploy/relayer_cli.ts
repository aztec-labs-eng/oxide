import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';

import { runAsScript } from '../lib/entrypoint.js';
import { requireVersionLabel } from './cli_args.js';
import { preflight } from './preflight.js';
import { seedRelayer } from './seed_relayer.js';
import { run as relayerApply, preconditions as relayerPreconditions } from './steps/relayer.js';

/**
 * The relayer deployable: one host per (env, version), its own image, its own signing key and a lifetime
 * nothing else shares — two versions' relayers run side by side through a migration. It has its own
 * bootstrap (`infra/relayer/bootstrap`), its own deploy role and its own state prefix, so it has its own
 * entrypoint rather than living under the resolver's.
 *
 * There is no pipeline here. A Terraform root, an image tag and a systemd unit are all desired state, so
 * `apply` converges them and is safe to run as often as you like.
 *
 *   oxide relayer apply --env <name> --version v4 [--force] [--plan]
 *   oxide relayer seed  --env <name> --version v4 [--relayer-key 0x…] [--force] [--plan]
 *
 * `seed` writes the version's L1 signer, generating one unless `--relayer-key` imports an already-funded
 * signer; `apply` applies `infra/relayer` for that version and starts the unit on the host it creates. An env
 * whose profile runs no first-party relayer has nothing to apply.
 */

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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  switch (command) {
    case 'apply':
      await apply(argv.slice(1));
      break;
    case 'seed':
      await seedRelayer(argv.slice(1));
      break;
    default:
      throw new Error(`unknown subcommand '${command ?? ''}' (one of: apply, seed).`);
  }
}

runAsScript(import.meta.url, main);
