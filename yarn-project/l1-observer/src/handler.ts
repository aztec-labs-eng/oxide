import { Attributes, Metrics, initTelemetry } from '@oxide/telemetry';

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { createPublicClient, formatUnits, http } from 'viem';

import { type L1EventStats, SsmEventStateStore, updateEventStats } from './l1_events.js';
import { type DeploymentManifest, type L1Stats, readL1Stats } from './l1_stats.js';

const SERVICE_NAME = 'oxide-l1-observer';
const secretsManager = new SecretsManagerClient({});
const ssm = new SSMClient({});

export async function handler(): Promise<void> {
  const config = readConfig(process.env);
  const [rpcUrl, manifest] = await Promise.all([readSecret(config.secretId), readManifest(config.manifestUrl)]);
  const client = createPublicClient({ transport: http(rpcUrl, { batch: true }) });
  const [stats, events] = await Promise.all([
    readL1Stats(client, manifest),
    updateEventStats({ client, manifest, store: new SsmEventStateStore(config.stateParameter, ssm) }),
  ]);
  await publishL1Stats({ stats, events, serviceVersion: config.serviceVersion });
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

export async function publishL1Stats(args: {
  stats: L1Stats;
  events: L1EventStats;
  serviceVersion: string;
}): Promise<void> {
  const telemetry = await initTelemetry({ serviceName: SERVICE_NAME, serviceVersion: args.serviceVersion });
  const meter = telemetry.getMeter(SERVICE_NAME);
  const tokenAttributes = { [Attributes.L1_OBSERVER_TOKEN_SYMBOL.name]: args.stats.tokenSymbol };
  recordSnapshotMetrics(meter, args.stats, tokenAttributes);
  recordEventMetrics(meter, { events: args.events, decimals: args.stats.decimals, tokenAttributes });
  await telemetry.flush();
}

type Meter = ReturnType<Awaited<ReturnType<typeof initTelemetry>>['getMeter']>;

function recordSnapshotMetrics(
  meter: Meter,
  stats: L1Stats,
  tokenAttributes: { 'oxide.l1_observer.token_symbol': string },
): void {
  meter
    .createGauge(Metrics.L1_OBSERVER_PORTAL_ESCROW_BALANCE)
    .record(formatTokenAmount(stats.totalPortalBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_ACTIVE_PORTAL_ESCROW_BALANCE)
    .record(formatTokenAmount(stats.activePortalBalance, stats.decimals), tokenAttributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_RETIRED_PORTAL_ESCROW_BALANCE)
    .record(formatTokenAmount(stats.retiredPortalBalance, stats.decimals), tokenAttributes);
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
  meter.createGauge(Metrics.L1_OBSERVER_TIP_RELEASED_COUNT).record(Number(args.events.tipReleasedCount));
  meter
    .createGauge(Metrics.L1_OBSERVER_TIP_RELEASED_VOLUME)
    .record(formatTokenAmount(args.events.tipReleasedVolume, args.decimals), args.tokenAttributes);
  meter.createGauge(Metrics.L1_OBSERVER_REGISTRATION_COUNT).record(Number(args.events.registrationCount));
  meter
    .createGauge(Metrics.L1_OBSERVER_REGISTRATION_FEES)
    .record(formatTokenAmount(args.events.registrationFees, args.decimals), args.tokenAttributes);
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function readSecret(secretId: string): Promise<string> {
  const result = await secretsManager.send(new GetSecretValueCommand({ SecretId: secretId }));
  const value = result.SecretString?.trim();
  if (!value || !/^https?:\/\//.test(value)) {
    throw new Error(`secret ${secretId} is not an HTTP(S) URL`);
  }
  return value;
}

async function readManifest(url: string): Promise<DeploymentManifest> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`manifest fetch returned HTTP ${response.status}`);
  }
  const manifest = (await response.json()) as DeploymentManifest;
  if (manifest.schemaVersion !== '3') {
    throw new Error(`unsupported manifest schema version: ${manifest.schemaVersion}`);
  }
  return manifest;
}

function formatTokenAmount(amount: bigint, decimals: number): number {
  return Number(formatUnits(amount, decimals));
}
