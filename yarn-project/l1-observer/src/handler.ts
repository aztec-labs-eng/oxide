import { Attributes, Metrics, initTelemetry } from '@oxide/telemetry';

import { S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { type PublicClient, createPublicClient, formatUnits, http } from 'viem';

import { type NodesByLabel, connectManifestNodes } from './aztec_node.js';
import { type CheckOutcome, runCheck } from './checks.js';
import { type DeploymentManifest, readManifest } from './deployment_manifest.js';
import { type L1EventStats, SsmEventStateStore, updateEventStats } from './l1_events.js';
import { type L1Stats, readL1Stats } from './l1_stats.js';
import { type L2TipAgesByLabel, readL2Tips } from './l2_tips.js';
import { S3SipaSweepStore } from './sipa_sweep_store.js';
import {
  type BroadcastStats,
  type SipaSweepCheckConfig,
  type SipaSweepStatsByLabel,
  updateSipaSweeps,
} from './sipa_sweeps.js';
import {
  type UnclaimedWithdrawalsByLabel,
  type WithdrawalCheckConfig,
  readUnclaimedWithdrawals,
} from './withdrawals.js';

const SERVICE_NAME = 'oxide-l1-observer';
const NODES_TIMEOUT_MS = 30_000;
const CHECK_TIMEOUT_MS = 60_000;
const secretsManager = new SecretsManagerClient({});
const ssm = new SSMClient({});
const s3 = new S3Client({});

export async function handler(): Promise<void> {
  const config = readConfig(process.env);
  const [rpcUrl, manifest] = await Promise.all([readL1RpcUrl(config.secretId), readManifest(config.manifestUrl)]);
  const client = createPublicClient({ transport: http(rpcUrl, { batch: true }) });
  const [stats, events, l2] = await Promise.all([
    readL1Stats(client, manifest),
    updateEventStats({ client, manifest, store: new SsmEventStateStore(config.stateParameter, ssm) }),
    runL2Checks({ client, manifest, env: process.env }),
  ]);
  await publishMetrics({ stats, events, l2, serviceVersion: config.serviceVersion });
}

interface Config {
  manifestUrl: string;
  secretId: string;
  serviceVersion: string;
  stateParameter: string;
}

function readConfig(env: NodeJS.ProcessEnv): Config {
  return {
    manifestUrl: requiredEnv(env, 'OXIDE_DEPLOYMENT_ENV_MANIFEST_URL'),
    secretId: requiredEnv(env, 'OXIDE_L1_OBSERVER_L1_RPC_SECRET_ID'),
    serviceVersion: requiredEnv(env, 'OXIDE_L1_OBSERVER_VERSION'),
    stateParameter: requiredEnv(env, 'OXIDE_L1_OBSERVER_STATE_PARAMETER'),
  };
}

export interface L2Checks {
  nodes: CheckOutcome<NodesByLabel>;
  tips: CheckOutcome<L2TipAgesByLabel>;
  withdrawals: CheckOutcome<UnclaimedWithdrawalsByLabel>;
  sipaSweeps: CheckOutcome<BroadcastStats>;
}

async function runL2Checks(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  env: NodeJS.ProcessEnv;
}): Promise<L2Checks> {
  const { client, manifest, env } = args;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const nodes = await runNodesCheck(manifest, env);
  const connected = nodes.value ?? new Map();
  const [tips, withdrawals, sipaSweeps] = await Promise.all([
    runCheck('l2_tips', () => readL2Tips(connected, nowSeconds), CHECK_TIMEOUT_MS),
    runCheck(
      'withdrawals',
      () => readUnclaimedWithdrawals({ client, manifest, nodes: connected, config: withdrawalConfig(env), nowSeconds }),
      CHECK_TIMEOUT_MS,
    ),
    runCheck(
      'sipa_sweeps',
      () =>
        updateSipaSweeps({
          client,
          manifest,
          nodes: connected,
          store: new S3SipaSweepStore(sipaStateLocation(env), s3),
          config: sipaSweepConfig(env),
          nowSeconds,
        }),
      CHECK_TIMEOUT_MS,
    ),
  ]);
  return { nodes, tips, withdrawals, sipaSweeps };
}

function sipaSweepConfig(env: NodeJS.ProcessEnv): SipaSweepCheckConfig {
  return {
    stuckAfterSeconds: integerEnv(env, 'OXIDE_L1_OBSERVER_SIPA_STUCK_AFTER_SECONDS', 3_600),
    rowTtlSeconds: integerEnv(env, 'OXIDE_L1_OBSERVER_SIPA_ROW_TTL_SECONDS', 1_209_600),
  };
}

function sipaStateLocation(env: NodeJS.ProcessEnv): { bucket: string; key: string } {
  return {
    bucket: requiredEnv(env, 'OXIDE_L1_OBSERVER_SIPA_STATE_BUCKET'),
    key: env.OXIDE_L1_OBSERVER_SIPA_STATE_KEY?.trim() || 'l1-observer/sipa-sweeps.json',
  };
}

function runNodesCheck(manifest: DeploymentManifest, env: NodeJS.ProcessEnv): Promise<CheckOutcome<NodesByLabel>> {
  return runCheck(
    'nodes',
    () =>
      connectManifestNodes(manifest, {
        ssm,
        secrets: secretsManager,
        versionsParameterPrefix: requiredEnv(env, 'OXIDE_L1_OBSERVER_VERSIONS_PARAMETER_PREFIX'),
      }),
    NODES_TIMEOUT_MS,
  );
}

function withdrawalConfig(env: NodeJS.ProcessEnv): WithdrawalCheckConfig {
  const lookbackBlocks = integerEnv(env, 'OXIDE_L1_OBSERVER_WITHDRAWAL_LOOKBACK_BLOCKS', 20_000);
  if (lookbackBlocks < 1) {
    throw new Error(`OXIDE_L1_OBSERVER_WITHDRAWAL_LOOKBACK_BLOCKS must be at least 1: ${lookbackBlocks}`);
  }
  return {
    lookbackBlocks,
    stuckAfterSeconds: integerEnv(env, 'OXIDE_L1_OBSERVER_WITHDRAWAL_STUCK_AFTER_SECONDS', 7_200),
  };
}

export async function publishMetrics(args: {
  stats: L1Stats;
  events: L1EventStats;
  l2: L2Checks;
  serviceVersion: string;
}): Promise<void> {
  const telemetry = await initTelemetry({ serviceName: SERVICE_NAME, serviceVersion: args.serviceVersion });
  const meter = telemetry.getMeter(SERVICE_NAME);
  const tokenAttributes = { [Attributes.L1_OBSERVER_TOKEN_SYMBOL.name]: args.stats.tokenSymbol };
  recordSnapshotMetrics(meter, args.stats, tokenAttributes);
  recordEventMetrics(meter, { events: args.events, decimals: args.stats.decimals, tokenAttributes });
  recordL2Metrics(meter, args.l2, { decimals: args.stats.decimals, symbol: args.stats.tokenSymbol });
  await telemetry.flush();
}

type Meter = ReturnType<Awaited<ReturnType<typeof initTelemetry>>['getMeter']>;

function recordSnapshotMetrics(
  meter: Meter,
  stats: L1Stats,
  tokenAttributes: { 'oxide.l1_observer.token_symbol': string },
): void {
  const portalBalance = formatTokenAmount(stats.portalBalance, stats.decimals);
  meter.createGauge(Metrics.L1_OBSERVER_PORTAL_ESCROW_BALANCE).record(portalBalance, tokenAttributes);
  meter.createGauge(Metrics.L1_OBSERVER_SIPA_DEPLOYED).record(stats.deployedSipaCount);
  meter.createGauge(Metrics.L1_OBSERVER_ACCOUNT_DEPLOYED).record(stats.deployedAccountCount);
  meter.createGauge(Metrics.L1_OBSERVER_PORTAL_FROZEN).record(stats.frozenPortalCount);
  meter
    .createGauge(Metrics.L1_OBSERVER_DEPOSIT_SUBSIDY_BALANCE)
    .record(formatTokenAmount(stats.depositSubsidyBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_SUBSIDY_BALANCE)
    .record(formatTokenAmount(stats.withdrawalSubsidyBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_PROVER_SUBSIDY_BALANCE)
    .record(formatTokenAmount(stats.proverSubsidyBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_FPC_FUNDER_BALANCE)
    .record(formatTokenAmount(stats.fpcFunderBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_FPC_FUNDER_BOUNTY)
    .record(formatTokenAmount(stats.fpcFunderBounty, stats.decimals), tokenAttributes);
}

function recordEventMetrics(
  meter: Meter,
  args: {
    events: L1EventStats;
    decimals: number;
    tokenAttributes: { 'oxide.l1_observer.token_symbol': string };
  },
): void {
  meter.createGauge(Metrics.L1_OBSERVER_DEPOSIT_COUNT).record(Number(args.events.depositCount));
  meter
    .createGauge(Metrics.L1_OBSERVER_DEPOSIT_VOLUME)
    .record(formatTokenAmount(args.events.depositVolume, args.decimals), args.tokenAttributes);
  meter.createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_COUNT).record(Number(args.events.withdrawalCount));
  meter
    .createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_VOLUME)
    .record(formatTokenAmount(args.events.withdrawalVolume, args.decimals), args.tokenAttributes);
  meter.createGauge(Metrics.L1_OBSERVER_REFUND_COUNT).record(Number(args.events.refundCount));
  meter
    .createGauge(Metrics.L1_OBSERVER_REFUND_VOLUME)
    .record(formatTokenAmount(args.events.refundVolume, args.decimals), args.tokenAttributes);
  meter.createGauge(Metrics.L1_OBSERVER_TIP_RELEASED_COUNT).record(Number(args.events.tipReleasedCount));
  meter
    .createGauge(Metrics.L1_OBSERVER_TIP_RELEASED_VOLUME)
    .record(formatTokenAmount(args.events.tipReleasedVolume, args.decimals), args.tokenAttributes);
  meter.createGauge(Metrics.L1_OBSERVER_REGISTRATION_COUNT).record(Number(args.events.registrationCount));
  meter
    .createGauge(Metrics.L1_OBSERVER_REGISTRATION_FEES)
    .record(formatTokenAmount(args.events.registrationFees, args.decimals), args.tokenAttributes);
}

function recordL2Metrics(meter: Meter, l2: L2Checks, token: { decimals: number; symbol: string }): void {
  for (const [label, tips] of l2.tips.value ?? []) {
    meter.createGauge(Metrics.L1_OBSERVER_L2_PROVEN_TIP_AGE).record(tips.provenAgeSeconds, labelAttributes(label));
    meter
      .createGauge(Metrics.L1_OBSERVER_L2_PROVEN_TIP_OVERDUE)
      .record(tips.provenOverdueSeconds, labelAttributes(label));
    meter
      .createGauge(Metrics.L1_OBSERVER_L2_FINALIZED_TIP_AGE)
      .record(tips.finalizedAgeSeconds, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_L2_PROVEN_TIP_BLOCK).record(tips.provenBlock, labelAttributes(label));
  }
  for (const [label, withdrawals] of l2.withdrawals.value ?? []) {
    meter.createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_UNCLAIMED).record(withdrawals.count, labelAttributes(label));
    meter
      .createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_UNCLAIMED_VOLUME)
      .record(formatTokenAmount(withdrawals.volume, token.decimals), {
        ...labelAttributes(label),
        [Attributes.L1_OBSERVER_TOKEN_SYMBOL.name]: token.symbol,
      });
    meter
      .createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_UNCLAIMED_OLDEST_AGE)
      .record(withdrawals.oldestAgeSeconds, labelAttributes(label));
  }
  recordSipaSweepMetrics(meter, l2);
}

function recordSipaSweepMetrics(meter: Meter, l2: L2Checks): void {
  recordSweepStats(meter, l2.sipaSweeps.value?.sweeps ?? new Map());
  recordSwapStats(meter, l2.sipaSweeps.value?.swaps ?? new Map());
  const failed = meter.createCounter(Metrics.L1_OBSERVER_CHECK_FAILED);
  for (const outcome of [l2.nodes, l2.tips, l2.withdrawals, l2.sipaSweeps]) {
    if (outcome.failed) {
      failed.add(1, { [Attributes.L1_OBSERVER_CHECK_NAME.name]: outcome.name });
    }
  }
}

function recordSweepStats(meter: Meter, stats: SipaSweepStatsByLabel): void {
  for (const [label, sweeps] of stats) {
    meter.createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_OPEN).record(sweeps.open, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_UNSWEPT).record(sweeps.unswept, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_DUST).record(sweeps.dust, labelAttributes(label));
    meter
      .createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_UNSWEPT_OLDEST_AGE)
      .record(sweeps.oldestUnsweptAgeSeconds, labelAttributes(label));
  }
}

function recordSwapStats(meter: Meter, stats: SipaSweepStatsByLabel): void {
  for (const [label, swaps] of stats) {
    meter.createGauge(Metrics.L1_OBSERVER_SWAP_OPEN).record(swaps.open, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_SWAP_UNEXECUTED).record(swaps.unswept, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_SWAP_DUST).record(swaps.dust, labelAttributes(label));
    meter
      .createGauge(Metrics.L1_OBSERVER_SWAP_UNEXECUTED_OLDEST_AGE)
      .record(swaps.oldestUnsweptAgeSeconds, labelAttributes(label));
  }
}

function labelAttributes(label: string): { 'oxide.l1_observer.deployment_label': string } {
  return { [Attributes.L1_OBSERVER_DEPLOYMENT_LABEL.name]: label };
}

function integerEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} is not a non-negative integer: ${raw}`);
  }
  return value;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function readL1RpcUrl(secretId: string): Promise<string> {
  const result = await secretsManager.send(new GetSecretValueCommand({ SecretId: secretId }));
  const value = result.SecretString?.trim();
  if (!value || !/^https?:\/\//.test(value)) {
    throw new Error(`secret ${secretId} is not an HTTP(S) URL`);
  }
  return value;
}

function formatTokenAmount(amount: bigint, decimals: number): number {
  return Number(formatUnits(amount, decimals));
}
