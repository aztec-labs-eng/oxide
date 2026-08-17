import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { evaluatePreconditions, formatPreconditionResults } from '@oxide/deploy-lib/preconditions.js';

import { runAsScript } from '../lib/entrypoint.js';
import { requireVersionLabel } from './cli_args.js';
import { ENV_GRAPH, topologicalOrder } from './env_graph.js';
import { fundFpc } from './steps/fund_fpc.js';

/**
 * Operations that belong to an environment rather than to one deployable, because they join two of them.
 * The protocol, relayer and resolver units each own one lifecycle and must not reach across; anything that
 * needs two units to be up at once lives here.
 *
 *   oxide env plan     --env <name> [--version v4]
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

/**
 * Print the graph and what stands between the environment and each node. Version-scoped nodes need
 * `--version`; without one they are listed and skipped, so `plan` still answers "what does this env need"
 * on an env that has no release yet. Reads only — nothing here applies anything.
 */
async function plan(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = parseStringFlag(argv, 'version');
  const ordered = topologicalOrder(ENV_GRAPH);
  process.stderr.write(`\noxide env plan: env=${env}${version ? ` version=${version}` : ' (no --version)'}\n`);

  const entries = ordered.flatMap(({ node }) =>
    node.preconditions && (!node.perVersion || version)
      ? [{ step: node.id, preconditions: node.preconditions({ env, version }) }]
      : [],
  );
  // Every node is 'selected': this is the whole environment, so nothing is produced by a step outside the run.
  const results = await evaluatePreconditions(entries, []);
  const byNode = new Map<string, typeof results>();
  for (const r of results) {
    byNode.set(r.step, [...(byNode.get(r.step) ?? []), r]);
  }

  let depth = -1;
  for (const { node, depth: d } of ordered) {
    if (d !== depth) {
      depth = d;
      process.stdout.write(`\n── wave ${d} ──\n`);
    }
    const checks = byNode.get(node.id);
    const state = checks
      ? checks.some(c => c.status === 'failed')
        ? 'BLOCKED'
        : 'ready'
      : node.perVersion && !version
        ? 'skipped'
        : 'unchecked';
    process.stdout.write(`  ${state.padEnd(9)} ${node.id.padEnd(26)} ${node.commandFor(env, version)}\n`);
    for (const line of formatPreconditionResults(checks ?? [])) {
      process.stdout.write(`    ${line.trim()}\n`);
    }
  }

  const blocked = results.filter(r => r.status === 'failed');
  process.stdout.write(
    `\n${ordered.length} nodes, ${results.length} preconditions checked, ${blocked.length} blocking.\n`,
  );
  if (!version) {
    process.stdout.write('Pass --version to check the per-release nodes too.\n');
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  switch (command) {
    case 'plan':
      await plan(argv.slice(1));
      break;
    case 'fund-fpc':
      await fundFpcCommand(argv.slice(1));
      break;
    default:
      throw new Error(`unknown subcommand '${command ?? ''}' (one of: plan, fund-fpc).`);
  }
}

runAsScript(import.meta.url, main);
