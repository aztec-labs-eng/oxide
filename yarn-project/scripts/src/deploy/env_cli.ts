import { approve, confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { evaluatePreconditions, formatPreconditionResults } from '@oxide/deploy-lib/preconditions.js';

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runAsScript } from '../lib/entrypoint.js';
import { childArgs } from './child_command.js';
import { requireVersionLabel } from './cli_args.js';
import { assertEnvironmentDestroyAllowed } from './environment_destroy.js';
import { DESTROY_SEQUENCE, ENV_GRAPH, type GraphNode, topologicalOrder, wavesOf } from './env_graph.js';
import { fundEnvironment } from './funding.js';
import { preflight } from './preflight.js';
import { fundFpc } from './steps/fund_fpc.js';
import { ensureUniswapPool } from './steps/uniswap_pool.js';
import { parseLiquidityTokens } from './uniswap_pool_config.js';
import { walkWaves } from './wave_runner.js';

/**
 * Operations that belong to an environment rather than to one deployable, because they join two of them.
 * The protocol, relayer and resolver units each own one lifecycle and must not reach across; anything that
 * needs two units to be up at once lives here.
 *
 *   oxide env plan     --env <name> [--version v4]
 *   oxide env apply    --env <name> [--version v4] [--from <node>] [--to <node>] [--only <node>] [--yes]
 *   oxide env destroy  --env <name> [--version v4] [--yes]
 *   oxide env fund     --env <name> --version v4 [--tokens N] [--plan] [--yes]
 *   oxide env uniswap-pool --env <name> --version v4 [--tokens N] [--plan] [--yes]
 *   oxide env fund-fpc --env <name> --version v4 [--wait-minutes N] [--no-claim] [--plan]
 */

/** Covers a relayer poll cycle. The bounty ramps over 24h, so a deferred swap wants a longer `--wait-minutes`. */
const DEFAULT_WAIT_MINUTES = 10;

/** The dispatcher this walk drives. Nodes run as the command `plan` prints, so both halves go through it. */
const OXIDE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'deploy', 'oxide');

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

async function fundEnvironmentCommand(argv: readonly string[]): Promise<void> {
  await fundEnvironment({
    env: parseEnvFlag(argv),
    version: requireVersionLabel(parseStringFlag(argv, 'version') ?? ''),
    tokens: parseStringFlag(argv, 'tokens'),
    plan: argv.includes('--plan'),
    yes: argv.includes('--yes'),
  });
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

async function uniswapPoolCommand(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = requireVersionLabel(parseStringFlag(argv, 'version') ?? '');
  process.stderr.write(`\noxide env uniswap-pool: env=${env} version=${version}\n`);
  await ensureUniswapPool({
    env,
    version,
    tokens: parseLiquidityTokens(parseStringFlag(argv, 'tokens')),
    plan: argv.includes('--plan'),
    yes: argv.includes('--yes'),
    poolManager: parseStringFlag(argv, 'pool-manager'),
    positionManager: parseStringFlag(argv, 'position-manager'),
    stateView: parseStringFlag(argv, 'state-view'),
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
  // Every node is selected: this is the whole environment, so nothing is produced by a step outside the run.
  const results = await evaluatePreconditions(entries, selectionOf(ordered.map(o => o.node)));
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

/**
 * What a walk covers, in both forms a precondition's `producedBy` can name it: the graph's `<unit>:<step>` id
 * and the bare step the unit's own CLI knows it by. Without this a whole-env walk reports every downstream
 * condition as failed, because nothing its own run will produce is recognised as selected.
 */
function selectionOf(nodes: readonly GraphNode[]): string[] {
  return nodes.flatMap(n => [n.id, n.id.slice(n.id.indexOf(':') + 1)]);
}

/** The preconditions declared by a set of graph nodes, in the form the shared evaluator accepts. */
function preconditionsOf(nodes: readonly GraphNode[], env: Env, version: string | undefined) {
  return nodes.flatMap(node =>
    node.preconditions ? [{ step: node.id, preconditions: node.preconditions({ env, version }) }] : [],
  );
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

interface NodeFailure {
  id: string;
  code: string;
}

/**
 * Run one wave. A lone node keeps the terminal, so a long Terraform run shows its progress; a wave of several
 * buffers each and prints them whole, because three applies interleaving line by line is unreadable.
 */
async function runWave(
  wave: readonly GraphNode[],
  env: Env,
  version: string | undefined,
  total: number,
  done: number,
): Promise<NodeFailure[]> {
  const started = (node: GraphNode, i: number): string =>
    `\n════════ ${done + i + 1}/${total}  ${node.id} ════════\n${node.commandFor(env, version)}`;

  if (wave.length === 1) {
    log(started(wave[0], 0));
    const code = await runNode(wave[0], env, version, 'inherit');
    return code === 0 ? [] : [{ id: wave[0].id, code: String(code) }];
  }

  log(`\n════════ ${done + 1}-${done + wave.length}/${total}  ${wave.map(n => n.id).join(' + ')} ════════`);
  log(wave.map(n => `  ${n.commandFor(env, version)}`).join('\n'));
  const results = await Promise.all(
    wave.map(async node => {
      const chunks: Buffer[] = [];
      const code = await runNode(node, env, version, 'pipe', c => chunks.push(c));
      return { node, code, output: Buffer.concat(chunks).toString() };
    }),
  );
  for (const { node, code, output } of results) {
    log(`\n──── ${node.id} (exit ${code}) ────`);
    process.stderr.write(output);
  }
  return results.filter(r => r.code !== 0).map(r => ({ id: r.node.id, code: String(r.code) }));
}

/** Spawn one node through the dispatcher, forwarding approval only when that child accepts it. */
function runNode(
  node: GraphNode,
  env: Env,
  version: string | undefined,
  stdio: 'inherit' | 'pipe',
  onChunk?: (chunk: Buffer) => void,
): Promise<number> {
  const args = childArgs(node.commandFor(env, version), node.childApproval);
  const child = spawn(OXIDE, args, { stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', c => onChunk?.(c as Buffer));
  child.stderr?.on('data', c => onChunk?.(c as Buffer));
  return new Promise(resolve => child.on('close', code => resolve(code ?? 1)));
}

/**
 * Walk the graph. Every node is run as the command `plan` printed for it — the orchestrator runs what it said
 * it would run, and the bash and TypeScript halves are driven the same way.
 *
 * Nodes with no edge between them run together; `--serial` runs one at a time when you want the terminal.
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
  // Check operator-supplied inputs before asking for approval or changing anything. Conditions backed by a
  // selected producer are skipped here because fresh state cannot satisfy them yet.
  await preflight(preconditionsOf(nodes, env, version), selectionOf(nodes), { log });

  // Asked once, here. That is the whole point of the units no longer asking.
  await approve(env, {
    yes: argv.includes('--yes'),
    question:
      `Apply ${nodes.length} nodes to '${env}'${version ? ` for '${version}'` : ''}` +
      `${blocker ? `, stopping before ${blocker.id}` : ''}?`,
    phrase: env,
  });

  const serial = argv.includes('--serial');
  await walkWaves(
    serial ? nodes.map(n => [n]) : wavesOf(nodes),
    async wave => {
      // Dependencies have completed now. Re-evaluate this wave with no selected producers so their outputs are
      // proved before a consumer runs; this makes a fresh walk possible without weakening resume runs.
      await preflight(preconditionsOf(wave, env, version), [], { log });
    },
    async (wave, done) => {
      const failures = await runWave(wave, env, version, nodes.length, done);
      if (failures.length > 0) {
        throw new Error(
          `${failures.map(f => `${f.id} (exit ${f.code})`).join(', ')}. Resume with --from ${failures[0].id}.`,
        );
      }
    },
  );
  log(`\nApplied ${nodes.length} nodes to '${env}'.`);
  if (blocker) {
    log(
      `\nStopped before ${blocker.id}, which needs a value only you have. Run it, then resume with --from ` +
        `${selected[halt + 1]?.id ?? '<next>'}:\n  ${blocker.commandFor(env, version)}`,
    );
  }
}

/**
 * Tear the environment down, running the inverses the graph's rows declare in the order `DESTROY_SEQUENCE`
 * fixes. Signing keys survive by omission from every destroy wave, so a rebuild reuses the same Ethereum
 * addresses; the contracts on chain survive because nothing can remove them.
 */
async function destroy(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  assertEnvironmentDestroyAllowed(env);
  const version = parseStringFlag(argv, 'version');
  const steps = DESTROY_SEQUENCE.filter(s => !s.perVersion || version);
  const skipped = DESTROY_SEQUENCE.filter(s => s.perVersion && !version);

  log(`\noxide env destroy: env=${env}${version ? ` version=${version}` : ''}`);
  for (const s of steps) {
    log(`  will destroy ${s.what}`);
  }
  for (const s of skipped) {
    log(`  SKIPPING ${s.what} — no --version given`);
  }

  // A destroy always asks, whatever the env approves for a deploy: that an environment is disposable is the
  // argument for tearing it down, not for doing so unasked.
  if (!argv.includes('--yes')) {
    await confirmPhrase(`Destroy ${steps.length} things on '${env}'? This is not reversible.`, `destroy ${env}`);
  }

  for (const [i, s] of steps.entries()) {
    const command = `oxide ${s.command} --env ${env}${s.perVersion ? ` --version ${version!}` : ''}`;
    log(`\n════════ ${i + 1}/${steps.length}  ${s.command} ════════\n${command}`);
    // Strictly one at a time, whatever an apply does: a destroy that half-succeeds is harder to reason about
    // than a slow one, and the trees come down in an order that matters.
    const code = await new Promise<number>(resolve =>
      spawn(OXIDE, [...command.split(' ').slice(1), '--yes'], { stdio: 'inherit' }).on('close', c => resolve(c ?? 1)),
    );
    if (code !== 0) {
      throw new Error(`${s.command} failed (exit ${code}). Later steps were not run; earlier ones stay destroyed.`);
    }
  }
  log(`\nDestroyed ${steps.length} things on '${env}'. Signing keys and on-chain contracts remain, on purpose.`);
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
    case 'destroy':
      await destroy(argv.slice(1));
      break;
    case 'fund-fpc':
      await fundFpcCommand(argv.slice(1));
      break;
    case 'fund':
      await fundEnvironmentCommand(argv.slice(1));
      break;
    case 'uniswap-pool':
      await uniswapPoolCommand(argv.slice(1));
      break;
    default:
      throw new Error(
        `unknown subcommand '${command ?? ''}' (one of: plan, apply, destroy, fund, uniswap-pool, fund-fpc).`,
      );
  }
}

runAsScript(import.meta.url, main);
