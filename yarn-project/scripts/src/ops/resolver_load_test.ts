import {
  type DeployEnv,
  hydrateProcessEnvFor,
  isAwsEnv,
  parseEnvFlag,
  parseStringFlag,
} from '@oxide/deploy-lib/aws_env.js';
import { EnvState } from '@oxide/deploy-lib/env_state.js';
import { getOrCreateAccount, setupContext } from '@oxide/deploy-lib/setup.js';

import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { getAddress } from 'viem';

import { runAsScript } from '../lib/entrypoint.js';
import {
  type LoadSummary,
  type RequestResult,
  resolveOnce,
  runBurst,
  runClosedLoop,
  runOpenLoop,
  summarize,
} from '../lib/resolver_load.js';
import { registerName } from './register_name.js';

/**
 * Load-profile the resolver gateway. Use `--env dev` (staging carries throwaway code). Subcommands:
 *
 *   setup    --env dev --version <v> [--names 20]   register loadtest-0..N.<ensDomain> (idempotent)
 *   baseline --env dev [--n 10]                     sequential proof-latency floor + a no-proof (unregistered) floor
 *   run      --env dev --concurrency C --duration S [--names N] [--out f.jsonl] [--cloudwatch <instance-id>]
 *   rate     --env dev --rate 2 --duration 600 [--names N] [--out f.jsonl]   offered-rate run (edge throttle)
 *   burst    --env dev --count 50 [--names N] [--out f.jsonl]                simultaneous fire (burst allowance)
 *   ramp     --env dev --steps 1,2,4,8,16 [--step-duration 180] [--names N]
 *
 * Resolution only succeeds for names registered in the env's AccountRegistry, so run `setup` first. `setup` pulls
 * all its config (L2 node, sponsored FPC, contracts) from SSM given `--version`, so no scripts/.env is needed. The
 * default per-(IP,name) rate limit is 20/hr; raise OXIDE_RESOLVER_RATE_REQUESTS_PER_HOUR on the host for sustained
 * load, or pass --respect-rate-limit to cap total requests at the safe burst. Target is resolved from SSM; override
 * with --url / --registry / --domain / --names-list. Never runs against prod.
 */
export async function run(): Promise<void> {
  const env = parseEnvFlag(process.argv);
  if (env === 'prod') {
    throw new Error('resolver-load-test refuses to target prod — load-test dev.');
  }
  const cmd = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : undefined;

  switch (cmd) {
    case 'setup':
      return await setup(env, intFlag('names', 20));
    case 'baseline':
      return await baseline(env, intFlag('n', 10));
    case 'run':
      return await runLoad(env);
    case 'rate':
      return await rateLoad(env);
    case 'burst':
      return await burstLoad(env);
    case 'ramp':
      return await ramp(env);
    default:
      throw new Error('usage: ops:resolver-load-test <setup|baseline|run|rate|burst|ramp> --env <env> [flags]');
  }
}

/** Resolved gateway target: base URL, AccountRegistry (CCIP sender), ENS domain, and the test name set. */
async function target(env: DeployEnv, nameCount: number) {
  const state = EnvState.forEnv(env);
  const [ssmUrl, contracts, ssmDomain] = await Promise.all([
    parseStringFlag(process.argv, 'url') ? Promise.resolve(undefined) : state.resolverServiceUrl(),
    state.getContracts(),
    parseStringFlag(process.argv, 'domain') ? Promise.resolve(undefined) : state.ensDomain(),
  ]);
  const base = parseStringFlag(process.argv, 'url') ?? ssmUrl!;
  const registry = getAddress(parseStringFlag(process.argv, 'registry') ?? contracts!.accountRegistry);
  const domain = parseStringFlag(process.argv, 'domain') ?? ssmDomain!;
  // `--names-list a.eth,b.eth` targets pre-existing registered names verbatim; otherwise generate loadtest-N.<domain>.
  const listed = parseStringFlag(process.argv, 'names-list');
  const names = listed
    ? listed
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : Array.from({ length: nameCount }, (_, i) => `loadtest-${i}.${domain}`);
  return { base, registry, domain, names };
}

async function setup(env: DeployEnv, nameCount: number): Promise<void> {
  // Pull the L2 node URL, sponsored FPC, and contract handles from version-scoped SSM so no scripts/.env is
  // required. registerName also needs ROLLUP_VERSION; we take it from the node itself below.
  if (isAwsEnv(env)) {
    const version = parseStringFlag(process.argv, 'version');
    if (!version) {
      throw new Error('setup on an AWS env needs --version <v> (e.g. --version v6) to hydrate config from SSM.');
    }
    await hydrateProcessEnvFor(env, version);
  }

  const { domain } = await target(env, nameCount);
  log(`setup: ensuring ${nameCount} accounts + registrations under *.${domain} (env ${env})`);
  const ctx = await setupContext();
  if (!process.env.ROLLUP_VERSION) {
    process.env.ROLLUP_VERSION = String(ctx.info.rollupVersion);
  }
  for (let i = 0; i < nameCount; i++) {
    const alias = `loadtest-${i}`;
    log(`[${i + 1}/${nameCount}] ${alias}`);
    await getOrCreateAccount(alias, ctx.wallet, ctx.paymentMethod);
    await registerName(env, alias);
  }
  log('setup complete.');
}

async function baseline(env: DeployEnv, n: number): Promise<void> {
  const { base, registry, names, domain } = await target(env, Math.max(1, n));
  const started = now();
  log(`baseline: ${n} sequential resolves against ${base}`);
  const results: RequestResult[] = [];
  for (let i = 0; i < n; i++) {
    const r = await resolveOnce(base, registry, names[i % names.length], started, now);
    results.push(r);
    const detail = r.sipa ? `sipa ${r.sipa}` : (r.error ?? '');
    log(`  #${i + 1} ${names[i % names.length]} → ${r.status} in ${r.ms}ms${detail ? ` (${detail})` : ''}`);
  }

  // No-proof floor: an unregistered name short-circuits before proving (currently a 500 from the gateway).
  const miss = await resolveOnce(base, registry, `loadtest-unregistered.${domain}`, started, now);
  log(`  unregistered → ${miss.status} in ${miss.ms}ms (no-proof floor)`);

  printSummary('baseline (proof floor)', summarize(results, now() - started));
}

async function runLoad(env: DeployEnv): Promise<void> {
  const concurrency = intFlag('concurrency', 4);
  const durationS = intFlag('duration', 120);
  const nameCount = intFlag('names', 20);
  const respectLimit = process.argv.includes('--respect-rate-limit');
  const cwInstance = parseStringFlag(process.argv, 'cloudwatch');
  const outPath = parseStringFlag(process.argv, 'out');
  const { base, registry, names } = await target(env, nameCount);

  const out = outPath ? createWriteStream(outPath) : undefined;
  let stopped = false;
  const summary = await drive({
    base,
    registry,
    names,
    concurrency,
    durationS,
    respectLimit,
    onResult: r => out?.write(JSON.stringify(r) + '\n'),
    shouldStop: cwInstance
      ? () => {
          if (!stopped && cpuCreditBalance(cwInstance) < CREDIT_ABORT_THRESHOLD) {
            log(`ABORT: CPUCreditBalance below ${CREDIT_ABORT_THRESHOLD} on ${cwInstance}`);
            stopped = true;
          }
          return stopped;
        }
      : undefined,
  });
  out?.end();
  printSummary(`run c=${concurrency} ${durationS}s`, summary.summary);
  if (cwInstance) {
    log(
      `CloudWatch ${cwInstance}: CPUUtilization=${cpuUtilization(cwInstance)}% CPUCreditBalance=${cpuCreditBalance(cwInstance)}`,
    );
  }
}

/** Offered-rate run: hold a fixed request rate regardless of latency, so the edge throttle is what gets measured. */
async function rateLoad(env: DeployEnv): Promise<void> {
  const rate = Number(parseStringFlag(process.argv, 'rate') ?? '2');
  const durationS = intFlag('duration', 600);
  const nameCount = intFlag('names', 20);
  const outPath = parseStringFlag(process.argv, 'out');
  const { base, registry, names } = await target(env, nameCount);

  const out = outPath ? createWriteStream(outPath) : undefined;
  log(`rate: ${rate} rps offered for ${durationS}s over ${names.length} names against ${base}`);
  const t0 = Date.now();
  const results = await runOpenLoop({
    base,
    registry,
    names,
    ratePerSec: rate,
    durationMs: durationS * 1000,
    now: () => Date.now(),
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    onResult: r => out?.write(JSON.stringify(r) + '\n'),
  });
  out?.end();
  const wallMs = Date.now() - t0;
  printSummary(`rate ${rate}rps ${durationS}s`, summarize(results, wallMs));
  log(`  offered=${((results.length / wallMs) * 1000).toFixed(2)} rps over ${(wallMs / 1000).toFixed(1)}s`);
}

/** Burst run: `count` resolves fired simultaneously against the stage's burst allowance. */
async function burstLoad(env: DeployEnv): Promise<void> {
  const count = intFlag('count', 50);
  const nameCount = intFlag('names', 20);
  const outPath = parseStringFlag(process.argv, 'out');
  const { base, registry, names } = await target(env, nameCount);

  log(`burst: ${count} simultaneous resolves over ${names.length} names against ${base}`);
  const t0 = Date.now();
  const results = await runBurst({ base, registry, names, count, now: () => Date.now() });
  const wallMs = Date.now() - t0;
  if (outPath) {
    const out = createWriteStream(outPath);
    for (const r of results) {
      out.write(JSON.stringify(r) + '\n');
    }
    out.end();
  }
  printSummary(`burst ${count}`, summarize(results, wallMs));
  log(`  wall=${(wallMs / 1000).toFixed(1)}s`);
}

async function ramp(env: DeployEnv): Promise<void> {
  const steps = (parseStringFlag(process.argv, 'steps') ?? '1,2,4,8,16').split(',').map(s => parseInt(s, 10));
  const stepDurationS = intFlag('step-duration', 180);
  const nameCount = intFlag('names', 20);
  const respectLimit = process.argv.includes('--respect-rate-limit');
  const { base, registry, names } = await target(env, nameCount);

  const rows: Array<{ c: number; s: LoadSummary }> = [];
  for (const concurrency of steps) {
    log(`ramp step: concurrency ${concurrency} for ${stepDurationS}s`);
    const { summary } = await drive({ base, registry, names, concurrency, durationS: stepDurationS, respectLimit });
    rows.push({ c: concurrency, s: summary });
    printSummary(`  c=${concurrency}`, summary);
  }
  log('\nramp table (concurrency, rps, p50, p99, statuses):');
  for (const { c, s } of rows) {
    log(`  c=${c}\trps=${s.rps.toFixed(2)}\tp50=${s.p50}ms\tp99=${s.p99}ms\t${JSON.stringify(s.statuses)}`);
  }
}

/** Shared closed-loop driver. `respectLimit` caps total requests to the no-host-change safe burst. */
async function drive(opts: {
  base: string;
  registry: `0x${string}`;
  names: string[];
  concurrency: number;
  durationS: number;
  respectLimit: boolean;
  onResult?: (r: RequestResult) => void;
  shouldStop?: () => boolean;
}): Promise<{ summary: LoadSummary; results: RequestResult[] }> {
  const started = now();
  let issued = 0;
  const burstCap = opts.respectLimit ? SAFE_BURST_PER_NAME * opts.names.length : Infinity;
  const results = await runClosedLoop({
    base: opts.base,
    registry: opts.registry,
    names: opts.names,
    concurrency: opts.concurrency,
    durationMs: opts.durationS * 1000,
    now,
    onResult: r => {
      issued++;
      opts.onResult?.(r);
    },
    shouldStop: () => issued >= burstCap || (opts.shouldStop?.() ?? false),
  });
  return { summary: summarize(results, now() - started), results };
}

// ── CloudWatch (shelled to the aws CLI to avoid a new SDK dependency) ────────────────────────────────

function cpuUtilization(instanceId: string): number {
  return latestMetric(instanceId, 'CPUUtilization');
}
function cpuCreditBalance(instanceId: string): number {
  return latestMetric(instanceId, 'CPUCreditBalance');
}

/** Latest 5-min datapoint for an EC2 metric, or NaN→Infinity-safe fallback if the CLI/metric is unavailable. */
function latestMetric(instanceId: string, metric: string): number {
  try {
    const out = execFileSync('aws', [
      'cloudwatch',
      'get-metric-statistics',
      '--namespace',
      'AWS/EC2',
      '--metric-name',
      metric,
      '--dimensions',
      `Name=InstanceId,Value=${instanceId}`,
      '--start-time',
      isoMinutesAgo(15),
      '--end-time',
      isoMinutesAgo(0),
      '--period',
      '300',
      '--statistics',
      'Average',
      '--query',
      'sort_by(Datapoints,&Timestamp)[-1].Average',
      '--output',
      'text',
    ]);
    const v = parseFloat(out.toString().trim());
    return Number.isFinite(v) ? Math.round(v * 100) / 100 : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────

const SAFE_BURST_PER_NAME = 20; // matches the gateway's default requestsPerHour bucket size
const CREDIT_ABORT_THRESHOLD = 50; // t3 CPU credits: abort sustained runs before starving account-service

function intFlag(name: string, dflt: number): number {
  const raw = parseStringFlag(process.argv, name);
  return raw === undefined ? dflt : parseInt(raw, 10);
}

function isoMinutesAgo(m: number): string {
  const d = new Date(Date.now() - m * 60_000);
  return d.toISOString();
}

function now(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function printSummary(label: string, s: LoadSummary): void {
  log(
    `${label}: total=${s.total} ok=${s.ok} rps=${s.rps.toFixed(2)} ` +
      `p50=${s.p50}ms p90=${s.p90}ms p99=${s.p99}ms min=${s.min}ms max=${s.max}ms statuses=${JSON.stringify(s.statuses)}`,
  );
}

function log(msg: string): void {
  console.error(msg);
}

runAsScript(import.meta.url, run);
