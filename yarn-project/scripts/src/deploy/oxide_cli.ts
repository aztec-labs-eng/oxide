import { runAsScript } from '../lib/entrypoint.js';
import { run as build } from './build_cli.js';
import { verbs as env } from './env_cli.js';
import { verbs as relayer } from './relayer_cli.js';
import { verbs as resolver } from './resolver_cli.js';
import { contracts as resolverContracts } from './resolver_contracts_cli.js';
import { verbs as version } from './version_cli.js';

/**
 * The one compiled entrypoint behind the bash dispatcher. `oxide` validates --env and execs this with
 * `<group> <verb> …`; every group's verbs live in that group's module, and this file only routes. `build` is
 * the one verbless group — artifacts are a function of the source, not of an env.
 */

type Handler = (argv: readonly string[]) => Promise<void>;

const GROUPS: Record<string, Record<string, Handler>> = {
  version,
  relayer,
  env,
  resolver: { ...resolver, contracts: resolverContracts },
};

async function main(): Promise<void> {
  const [group, ...rest] = process.argv.slice(2);
  if (group === 'build') {
    await build(rest);
    return;
  }
  const verbs = GROUPS[group ?? ''];
  if (!verbs) {
    throw new Error(`unknown group '${group ?? ''}' (one of: build, ${Object.keys(GROUPS).join(', ')}).`);
  }
  const [verb, ...argv] = rest;
  const handler = verbs[verb ?? ''];
  if (!handler) {
    throw new Error(`unknown command '${group} ${verb ?? ''}' (one of: ${Object.keys(verbs).join(', ')}).`);
  }
  await handler(argv);
}

runAsScript(import.meta.url, main);
