import { approve } from '@oxide/deploy-lib/approval.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { evaluatePreconditions, formatPreconditionResults } from '@oxide/deploy-lib/preconditions.js';

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';
import { requireVersionLabel } from './cli_args.js';
import { ENV_GRAPH, type GraphNode, topologicalOrder } from './env_graph.js';
import { preflight } from './preflight.js';
import { fundFpc } from './steps/fund_fpc.js';

/**
 * Operations that belong to an environment rather than to one deployable, because they join two of them.
 * The protocol, relayer and resolver units each own one lifecycle and must not reach across; anything that
 * needs two units to be up at once lives here.
 *
 *   oxide env plan     --env <name> [--version v4]
 *   oxide env apply    --env <name> [--version v4] [--from <node>] [--to <node>] [--only <node>] [--yes]
 *   oxide env fund-fpc --env <name> --version v4 [--wait-minutes N] [--no-claim] [--plan]
 */

/** Covers a relayer poll cycle. The bounty ramps over 24h, so a deferred swap wants a longer `--wait-minutes`. */
const DEFAULT_WAIT_MINUTES = 10;

/** The dispatcher this walk drives. Nodes run as the command `plan` prints, so both halves go through it. */
const OXIDE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'deploy', 'oxide');

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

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

/** The nodes a walk covers, in dependency order, narrowed by --only / --from / --to. */
function select(argv: readonly string[]): GraphNode[] {
  const ordered = topologicalOrder().map(o => o.node);
  const pick = (flag: string): GraphNode | undefined => {
    const id = parseStringFlag(argv, flag);
    if (!id) {
      return undefined;
    }
    const node = ordered.find(n => n.id === id);
    if (!node) {
      throw new Error(`unknown --${flag} node '${id}'. Run \`oxide env plan\` for the list.`);
    }
    return node;
  };
  const only = pick('only');
  if (only) {
    return [only];
  }
  const from = pick('from');
  const to = pick('to');
  const start = from ? ordered.indexOf(from) : 0;
  const end = to ? ordered.indexOf(to) : ordered.length - 1;
  if (start > end) {
    throw new Error(`--from '${from!.id}' comes after --to '${to!.id}'.`);
  }
  return ordered.slice(start, end + 1);
}

/**
 * Walk the graph. Every node is run as the command `plan` printed for it — the orchestrator runs what it said
 * it would run, and the bash and TypeScript halves are driven the same way.
 *
 * Sequential on purpose. The three bootstrap trees are proven to converge in parallel, but three Terraform runs
 * interleaving on one terminal is its own problem, and a walk being right matters more than it being quick.
 */
async function apply(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = parseStringFlag(argv, 'version');
  const selected = select(argv);

  // Stop at the first node needing a value only a person has, rather than refusing the whole walk: the nodes
  // before it are still work this can do.
  const halt = selected.findIndex(n => n.manual);
  const nodes = halt === -1 ? selected : selected.slice(0, halt);
  const blocker = halt === -1 ? undefined : selected[halt];

  const needsVersion = nodes.filter(n => n.perVersion);
  if (needsVersion.length > 0 && !version) {
    const which = needsVersion.map(n => n.id).join(', ');
    throw new Error(`--version is required: ${which} ${needsVersion.length === 1 ? 'is' : 'are'} per release.`);
  }
  if (nodes.length === 0) {
    throw new Error(
      `${blocker!.id} needs a value only you have, and it is first. Run it, then resume with --from ` +
        `${selected[halt + 1]?.id ?? '<next>'}:\n  ${blocker!.commandFor(env, version)}`,
    );
  }

  log(`\noxide env apply: env=${env}${version ? ` version=${version}` : ''} nodes=${nodes.length}`);
  await preflight(
    nodes.flatMap(n => (n.preconditions ? [{ step: n.id, preconditions: n.preconditions({ env, version }) }] : [])),
    [],
    { log },
  );

  // Asked once, here. That is the whole point of the units no longer asking.
  await approve(env, {
    yes: argv.includes('--yes'),
    question:
      `Apply ${nodes.length} nodes to '${env}'${version ? ` for '${version}'` : ''}` +
      `${blocker ? `, stopping before ${blocker.id}` : ''}?`,
    phrase: env,
  });

  for (const [i, node] of nodes.entries()) {
    const command = node.commandFor(env, version);
    log(`\n════════ ${i + 1}/${nodes.length}  ${node.id} ════════\n${command}`);
    const result = spawnSync(OXIDE, [...command.split(' ').slice(1), '--yes'], { stdio: 'inherit' });
    if (result.status !== 0) {
      throw new Error(
        `${node.id} failed (exit ${result.status ?? 'signal ' + result.signal}). Resume with --from ${node.id}.`,
      );
    }
  }
  log(`\nApplied ${nodes.length} nodes to '${env}'.`);
  if (blocker) {
    log(
      `\nStopped before ${blocker.id}, which needs a value only you have. Run it, then resume with --from ` +
        `${selected[halt + 1]?.id ?? '<next>'}:\n  ${blocker.commandFor(env, version)}`,
    );
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const command = argv[0];
  switch (command) {
    case 'plan':
      await plan(argv.slice(1));
      break;
    case 'apply':
      await apply(argv.slice(1));
      break;
    case 'fund-fpc':
      await fundFpcCommand(argv.slice(1));
      break;
    default:
      throw new Error(`unknown subcommand '${command ?? ''}' (one of: plan, apply, fund-fpc).`);
  }
}

runAsScript(import.meta.url, main);
