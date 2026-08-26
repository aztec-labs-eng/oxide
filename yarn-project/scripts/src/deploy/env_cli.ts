import { approve, confirmPhrase } from '@oxide/deploy-lib/approval.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import {
  type PreconditionResult,
  evaluatePreconditions,
  formatPreconditionResults,
} from '@oxide/deploy-lib/preconditions.js';
import { ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import { listStagedVersions } from '@oxide/deploy-lib/state.js';

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { childArgs } from './child_command.js';
import { requireVersionLabel } from './cli_args.js';
import { clearLoadedEnvironment, loadDeploymentEnvFile } from './env_file.js';
import { DESTROY_SEQUENCE, ENV_GRAPH, type GraphNode, topologicalOrder, wavesOf } from './env_graph.js';
import {
  assertEnvironmentDestroyAllowed,
  assertEnvironmentVersionsCovered,
  selectDestroySteps,
} from './environment_destroy.js';
import { fundEnvironment } from './funding.js';
import { revokeKeyGrantsCommand } from './key_grants.js';
import { preflight } from './preflight.js';
import { reconcileDestroyCommand } from './reconcile_destroy.js';
import { purgeSecretResidueCommand } from './secret_residue.js';
import {
  DEPLOY_SOURCE_COMMIT_ENV,
  requireCleanDeploymentStart,
  requirePinnedDeploymentSource,
} from './source_policy.js';
import { fundFpc } from './steps/fund_fpc.js';
import { publishDeployment } from './steps/publish_manifest.js';
import { ensureUniswapPool } from './steps/uniswap_pool.js';
import { parseLiquidityTokens } from './uniswap_pool_config.js';
import { prefixedLineWriter, walkWaves } from './wave_runner.js';

const DEFAULT_WAIT_MINUTES = 10;
const UINT256_MAX = (1n << 256n) - 1n;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const OXIDE = path.join(REPO_ROOT, 'deploy', 'oxide');

function log(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

export interface RegistrationPolicyOptions {
  registrationMin?: string;
  registrationFee?: string;
}

function uint256Flag(argv: readonly string[], flag: string): string | undefined {
  const raw = parseStringFlag(argv, flag);
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw) || BigInt(raw) > UINT256_MAX) {
    throw new Error(`--${flag} must be a uint256 in base units (got '${raw}').`);
  }
  return raw;
}

export function registrationPolicyOptions(argv: readonly string[]): RegistrationPolicyOptions {
  return {
    registrationMin: uint256Flag(argv, 'registration-min'),
    registrationFee: uint256Flag(argv, 'registration-fee'),
  };
}

async function fundEnvironmentCommand(argv: readonly string[]): Promise<void> {
  await fundEnvironment({
    env: parseEnvFlag(argv),
    version: requireVersionLabel(parseStringFlag(argv, 'version') ?? ''),
    tokens: parseStringFlag(argv, 'tokens'),
    plan: argv.includes('--plan'),
    fundToTarget: argv.includes('--fund-to-target'),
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

async function publishCommand(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = requireVersionLabel(parseStringFlag(argv, 'version') ?? '');
  await approve(env, {
    yes: argv.includes('--yes'),
    question: `Publish a concrete deployment of '${version}' to '${env}'?`,
    phrase: version,
  });
  await publishDeployment({ env, version });
}

function paint(code: number, value: string): string {
  return process.stdout.isTTY && process.env.NO_COLOR === undefined ? `\x1b[${code}m${value}\x1b[0m` : value;
}

async function plan(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const version = parseStringFlag(argv, 'version');
  const registrationPolicy = registrationPolicyOptions(argv);
  const ordered = topologicalOrder(ENV_GRAPH);
  process.stderr.write(`\noxide env plan: env=${env}${version ? ` version=${version}` : ' (no --version)'}\n`);

  const selected = selectionOf(ordered.map(o => o.node));
  const pendingByNode = new Map<string, Promise<PreconditionResult[]>>();
  for (const { node } of ordered) {
    if (node.preconditions && (!node.perVersion || version)) {
      pendingByNode.set(
        node.id,
        evaluatePreconditions([{ step: node.id, preconditions: node.preconditions({ env, version }) }], selected),
      );
    }
  }

  const results: PreconditionResult[] = [];
  let depth = -1;
  for (const { node, depth: d } of ordered) {
    if (d !== depth) {
      depth = d;
      process.stdout.write(paint(36, `\n── wave ${d} ──\n`));
    }
    const pending = pendingByNode.get(node.id);
    if (pending) {
      process.stdout.write(`  checking  ${node.id}\n`);
    }
    const checks = pending ? await pending : undefined;
    results.push(...(checks ?? []));
    const state = checks
      ? checks.some(c => c.status === 'failed')
        ? 'BLOCKED'
        : 'ready'
      : node.perVersion && !version
        ? 'skipped'
        : 'unchecked';
    const stateColor = state === 'BLOCKED' ? 31 : state === 'ready' ? 32 : state === 'skipped' ? 2 : 33;
    process.stdout.write(
      `  ${paint(stateColor, state.padEnd(9))} ${node.id.padEnd(26)} ` +
        `${commandForRun(node, env, version, false, false, registrationPolicy)}\n`,
    );
    for (const line of formatPreconditionResults(checks ?? [])) {
      process.stdout.write(`    ${line.trim()}\n`);
    }
  }

  const blocked = results.filter(r => r.status === 'failed');
  const summary = `\n${ordered.length} nodes, ${results.length} preconditions checked, ${blocked.length} blocking.\n`;
  process.stdout.write(paint(blocked.length > 0 ? 31 : 32, summary));
  process.exitCode = blocked.length > 0 ? 1 : 0;
  if (!version) {
    process.stdout.write('Pass --version to check the per-release nodes too.\n');
  }
}

function selectionOf(nodes: readonly GraphNode[]): string[] {
  return nodes.map(n => n.id);
}

function preconditionsOf(nodes: readonly GraphNode[], env: Env, version: string | undefined) {
  return nodes.flatMap(node =>
    node.preconditions ? [{ step: node.id, preconditions: node.preconditions({ env, version }) }] : [],
  );
}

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

/** An interactive node prompts on stdin, which a multi-node wave detaches — give each its own
 *  single-node wave (which runs with the terminal inherited) and keep the rest together. */
function splitOutInteractive(wave: GraphNode[]): GraphNode[][] {
  const interactive = wave.filter(n => n.interaction === 'interactive');
  const rest = wave.filter(n => n.interaction !== 'interactive');
  return [...interactive.map(n => [n]), ...(rest.length > 0 ? [rest] : [])];
}

export function commandForRun(
  node: GraphNode,
  env: Env,
  version: string | undefined,
  suppliedManualInputs: boolean,
  fundToTarget: boolean,
  registrationPolicy: RegistrationPolicyOptions = {},
): string {
  let command =
    suppliedManualInputs && node.id === 'resolver:seed'
      ? `oxide resolver seed --env ${env}`
      : suppliedManualInputs && node.id === 'env:fund'
        ? `oxide env fund --env ${env} --version ${version!}`
        : node.commandFor(env, version);
  if (fundToTarget && node.id === 'env:fund') {
    command += ' --fund-to-target';
  }
  if (node.id === 'resolver:contracts') {
    if (registrationPolicy.registrationMin !== undefined) {
      command += ` --registration-min ${registrationPolicy.registrationMin}`;
    }
    if (registrationPolicy.registrationFee !== undefined) {
      command += ` --registration-fee ${registrationPolicy.registrationFee}`;
    }
  }
  return command;
}

async function runWave(
  wave: readonly GraphNode[],
  env: Env,
  version: string | undefined,
  suppliedManualInputs: boolean,
  fundToTarget: boolean,
  registrationPolicy: RegistrationPolicyOptions,
  total: number,
  done: number,
): Promise<NodeFailure[]> {
  const commandFor = (node: GraphNode): string =>
    commandForRun(node, env, version, suppliedManualInputs, fundToTarget, registrationPolicy);
  const started = (node: GraphNode, i: number): string =>
    `\n════════ ${done + i + 1}/${total}  ${node.id} ════════\n${commandFor(node)}`;

  if (wave.length === 1) {
    log(started(wave[0], 0));
    const startedAt = Date.now();
    const code = await runNode(wave[0], commandFor(wave[0]), 'inherit');
    log(`──── ${wave[0].id} finished (exit ${code}, ${((Date.now() - startedAt) / 1000).toFixed(1)}s) ────`);
    return code === 0 ? [] : [{ id: wave[0].id, code: String(code) }];
  }

  log(`\n════════ ${done + 1}-${done + wave.length}/${total}  ${wave.map(n => n.id).join(' + ')} ════════`);
  log(wave.map(n => `  ${commandFor(n)}`).join('\n'));
  const results = await Promise.all(
    wave.map(async node => {
      const stdout = prefixedLineWriter(`[${node.id}] `);
      const stderr = prefixedLineWriter(`[${node.id}] `);
      const startedAt = Date.now();
      log(`[${node.id}] started`);
      const code = await runNode(
        node,
        commandFor(node),
        'pipe',
        chunk => stdout.write(chunk),
        chunk => stderr.write(chunk),
      );
      stdout.end();
      stderr.end();
      log(`[${node.id}] finished (exit ${code}, ${((Date.now() - startedAt) / 1000).toFixed(1)}s)`);
      return { node, code };
    }),
  );
  return results.filter(r => r.code !== 0).map(r => ({ id: r.node.id, code: String(r.code) }));
}

function runNode(
  node: GraphNode,
  command: string,
  stdio: 'inherit' | 'pipe',
  onStdout?: (chunk: Buffer) => void,
  onStderr?: (chunk: Buffer) => void,
): Promise<number> {
  const args = childArgs(command, node.childApproval);
  const child = spawn(OXIDE, args, { stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', c => onStdout?.(c as Buffer));
  child.stderr?.on('data', c => onStderr?.(c as Buffer));
  return new Promise(resolve =>
    child.on('close', code => {
      clearConsumedInputs(node.id);
      resolve(code ?? 1);
    }),
  );
}

async function apply(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  const envFile = parseStringFlag(argv, 'env-file');
  const loaded = envFile ? loadDeploymentEnvFile(envFile) : new Set<string>();
  const priorPinnedCommit = process.env[DEPLOY_SOURCE_COMMIT_ENV];
  try {
    const pinnedCommit = requireCleanDeploymentStart(REPO_ROOT).commit;
    process.env[DEPLOY_SOURCE_COMMIT_ENV] = pinnedCommit;
    await applyLoaded(argv, env, envFile !== undefined, pinnedCommit);
  } finally {
    if (priorPinnedCommit === undefined) {
      delete process.env[DEPLOY_SOURCE_COMMIT_ENV];
    } else {
      process.env[DEPLOY_SOURCE_COMMIT_ENV] = priorPinnedCommit;
    }
    clearLoadedEnvironment(loaded);
  }
}

async function applyLoaded(
  argv: readonly string[],
  env: Env,
  suppliedManualInputs: boolean,
  pinnedCommit: string,
): Promise<void> {
  const versionFlag = parseStringFlag(argv, 'version');
  const fundToTarget = argv.includes('--fund-to-target');
  const registrationPolicy = registrationPolicyOptions(argv);
  if (versionFlag && process.env.DEPLOY_VERSION && versionFlag !== process.env.DEPLOY_VERSION) {
    throw new Error('--version and DEPLOY_VERSION disagree');
  }
  const version = versionFlag ?? process.env.DEPLOY_VERSION;
  if (version) {
    requireVersionLabel(version);
  }
  const selected = select(argv);

  const halt = suppliedManualInputs ? -1 : selected.findIndex(n => n.manual);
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
  await preflight(preconditionsOf(nodes, env, version), selectionOf(nodes), { log });

  await approve(env, {
    yes: argv.includes('--yes'),
    question:
      `Apply ${nodes.length} nodes to '${env}'${version ? ` for '${version}'` : ''}` +
      `${blocker ? `, stopping before ${blocker.id}` : ''}?`,
    phrase: env,
  });

  const serial = argv.includes('--serial');
  await walkWaves(
    serial ? nodes.map(n => [n]) : wavesOf(nodes).flatMap(splitOutInteractive),
    async wave => {
      requirePinnedDeploymentSource(REPO_ROOT, pinnedCommit);
      await preflight(preconditionsOf(wave, env, version), [], { log });
      requirePinnedDeploymentSource(REPO_ROOT, pinnedCommit);
    },
    async (wave, done) => {
      const failures = await runWave(
        wave,
        env,
        version,
        suppliedManualInputs,
        fundToTarget,
        registrationPolicy,
        nodes.length,
        done,
      );
      if (failures.length > 0) {
        throw new Error(
          `${failures.map(f => `${f.id} (exit ${f.code})`).join(', ')}. Resume with --from ${failures[0].id}.`,
        );
      }
      requirePinnedDeploymentSource(REPO_ROOT, pinnedCommit);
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

function clearConsumedInputs(nodeId: string): void {
  const keys: Record<string, string[]> = {
    'world:secrets': ['OXIDE_SECRET_L1_RPC_URL', 'OXIDE_SECRET_ETHERSCAN_API_KEY'],
    'resolver:secrets': [
      'OXIDE_SECRET_RESOLVER_DOMAIN_OWNER',
      'OXIDE_SECRET_RESOLVER_CLAIM_FPC_CLASS_ID',
      'OXIDE_SECRET_RESOLVER_CLAIM_FPC_PASSWORD_HASH',
      'OXIDE_SECRET_RESOLVER_CLAIM_FPC_SALT',
      'OXIDE_SECRET_RESOLVER_PIMLICO_API_KEY',
      'OXIDE_SECRET_RESOLVER_PIMLICO_SPONSORSHIP_POLICY_ID',
    ],
    'relayer:secrets': ['OXIDE_SECRET_RELAYER_PROVER_NODE_URL'],
    'resolver:seed': ['AZTEC_NODE_URL', 'ENS_DOMAIN', 'ENS_REGISTRY', 'ENS_VERSION'],
    'env:fund': ['FUNDER_KEY', 'FUNDER_ADDRESS'],
  };
  clearLoadedEnvironment(keys[nodeId] ?? []);
}

async function destroy(argv: readonly string[]): Promise<void> {
  const env = parseEnvFlag(argv);
  assertEnvironmentDestroyAllowed(env);
  const version = parseStringFlag(argv, 'version');

  // A tree destroy under a standing version orphans its fleet and relayer host, so versions this
  // destroy will not tear down must not exist.
  const resolverState = ResolverState.forEnv(env);
  const [staged, liveVersion, pendingCutover] = await Promise.all([
    listStagedVersions(env),
    resolverState.getLiveVersion(),
    resolverState.getPendingCutover(),
  ]);
  assertEnvironmentVersionsCovered(env, staged, liveVersion, pendingCutover?.version, version);

  const { steps, done, skipped } = selectDestroySteps(DESTROY_SEQUENCE, {
    version,
    from: parseStringFlag(argv, 'from'),
  });

  log(`\noxide env destroy: env=${env}${version ? ` version=${version}` : ''}`);
  for (const s of done) {
    log(`  RESUMED PAST ${s.what}`);
  }
  for (const s of steps) {
    log(`  will destroy ${s.what}`);
  }
  for (const s of skipped) {
    log(`  SKIPPING ${s.what} — no --version given`);
  }

  if (!argv.includes('--yes')) {
    await confirmPhrase(`Destroy ${steps.length} things on '${env}'? This is not reversible.`, `destroy ${env}`);
  }

  for (const [i, s] of steps.entries()) {
    const command =
      `oxide ${s.command} --env ${env}` + (s.perVersion ? ` --version ${version!} --environment-destroy` : '');
    log(`\n════════ ${i + 1}/${steps.length}  ${s.command} ════════\n${command}`);
    const code = await new Promise<number>(resolve =>
      spawn(OXIDE, [...command.split(' ').slice(1), '--yes'], {
        stdio: 'inherit',
        env: s.perVersion ? { ...process.env, OXIDE_ENV_DESTROY_CHILD: '1' } : process.env,
      }).on('close', c => resolve(c ?? 1)),
    );
    if (code !== 0) {
      throw new Error(
        `${s.command} failed (exit ${code}). Later steps were not run; earlier ones stay destroyed. ` +
          `Fix the cause, then resume with:\n  oxide env destroy --env ${env}` +
          `${version ? ` --version ${version}` : ''} --from ${s.id}`,
      );
    }
  }
  log(`\nDestroyed ${steps.length} things on '${env}'. Signing keys and on-chain contracts remain, on purpose.`);
}

export const verbs = {
  plan,
  apply,
  publish: publishCommand,
  destroy,
  'purge-secret-residue': purgeSecretResidueCommand,
  'revoke-key-grants': revokeKeyGrantsCommand,
  'reconcile-destroy': reconcileDestroyCommand,
  fund: fundEnvironmentCommand,
  'uniswap-pool': uniswapPoolCommand,
  'fund-fpc': fundFpcCommand,
};
