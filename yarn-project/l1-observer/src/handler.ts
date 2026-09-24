import { Attributes, Metrics, initTelemetry } from '@oxide/telemetry';

import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { createPublicClient, formatUnits, http } from 'viem';

import { readManifest, singleAddress } from './deployment_manifest.js';
import { type L1EventStats, SsmEventStateStore, updateEventStats } from './l1_events.js';
import { type L1Stats, readL1Stats } from './l1_stats.js';
import { type PortalWatchResult, readPortalWatch, watchedPortals } from './portal_watch.js';
import { type ProgressResult, updateProgress } from './progress.js';
import { PROTOCOL_EVENT_KINDS, emptyProtocolEventCounts } from './protocol_events.js';

const SERVICE_NAME = 'oxide-l1-observer';
const secretsManager = new SecretsManagerClient({});
const ssm = new SSMClient({});

export async function handler(): Promise<void> {
  const config = readConfig(process.env);
  const [rpcUrl, manifest] = await Promise.all([readSecret(config.secretId), readManifest(config.manifestUrl)]);
  const client = createPublicClient({ transport: http(rpcUrl, { batch: true }) });
  const store = new SsmEventStateStore(config.stateParameter, ssm);
  const [stats, events] = await Promise.all([
    readL1Stats(client, manifest),
    updateEventStats({ client, manifest, store }),
  ]);
  const progress = await updateProgress({
    client,
    manifest,
    store,
    state: events,
    nowSeconds: BigInt(Math.floor(Date.now() / 1000)),
    fpcBountyOffered: stats.fpcFunderBounty > 0n,
  });
  const watch = await readPortalWatch({
    client,
    token: singleAddress(manifest, 'token'),
    portals: watchedPortals(manifest, events.knownPortals),
  });
  await publishL1Stats({ stats, events, watch, progress, serviceVersion: config.serviceVersion });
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
  watch: PortalWatchResult;
  progress: ProgressResult;
  serviceVersion: string;
  nowSeconds?: number;
}): Promise<void> {
  const telemetry = await initTelemetry({ serviceName: SERVICE_NAME, serviceVersion: args.serviceVersion });
  const meter = telemetry.getMeter(SERVICE_NAME);
  const tokenAttributes = { [Attributes.L1_OBSERVER_TOKEN_SYMBOL.name]: args.stats.tokenSymbol };
  recordSnapshotMetrics(meter, args.stats, tokenAttributes);
  recordEventMetrics(meter, { events: args.events, decimals: args.stats.decimals, tokenAttributes });
  recordWatchMetrics(meter, {
    watch: args.watch,
    events: args.events,
    decimals: args.stats.decimals,
    tokenSymbol: args.stats.tokenSymbol,
    nowSeconds: args.nowSeconds ?? Math.floor(Date.now() / 1000),
  });
  recordProgressMetrics(meter, args.events, args.progress);
  await telemetry.flush();
}

function recordProgressMetrics(meter: Meter, events: L1EventStats, progress: ProgressResult): void {
  const counts = events.protocolEvents ?? emptyProtocolEventCounts();
  for (const kind of PROTOCOL_EVENT_KINDS) {
    meter
      .createGauge(Metrics.L1_OBSERVER_PROTOCOL_EVENT_COUNT)
      .record(counts[kind], { [Attributes.L1_OBSERVER_EVENT.name]: kind });
  }
  meter.createGauge(Metrics.L1_OBSERVER_ROLLUP_PROVEN_AGE).record(progress.provenAgeSeconds);
  meter.createGauge(Metrics.L1_OBSERVER_FPC_UNFUNDED_AGE).record(progress.fpcUnfundedAgeSeconds);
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

function recordWatchMetrics(
  meter: Meter,
  args: { watch: PortalWatchResult; events: L1EventStats; decimals: number; tokenSymbol: string; nowSeconds: number },
): void {
  const { watch, events, decimals, tokenSymbol, nowSeconds } = args;
  for (const portal of watch.portals) {
    const label = { [Attributes.L1_OBSERVER_PORTAL_LABEL.name]: portal.label };
    const tokenLabel = { ...label, [Attributes.L1_OBSERVER_TOKEN_SYMBOL.name]: tokenSymbol };
    meter
      .createGauge(Metrics.L1_OBSERVER_PORTAL_BALANCE)
      .record(formatTokenAmount(portal.balance, decimals), tokenLabel);
    meter.createGauge(Metrics.L1_OBSERVER_PORTAL_IS_FROZEN).record(portal.frozen ? 1 : 0, label);
    meter
      .createGauge(Metrics.L1_OBSERVER_PORTAL_NET_OUTFLOW)
      .record(formatTokenAmount(portal.netOutflow, decimals), tokenLabel);
    if (portal.depositSubsidyBalance !== undefined) {
      meter
        .createGauge(Metrics.L1_OBSERVER_PORTAL_DEPOSIT_SUBSIDY_BALANCE)
        .record(formatTokenAmount(portal.depositSubsidyBalance, decimals), tokenLabel);
    }
    if (portal.withdrawalSubsidyBalance !== undefined) {
      meter
        .createGauge(Metrics.L1_OBSERVER_PORTAL_WITHDRAWAL_SUBSIDY_BALANCE)
        .record(formatTokenAmount(portal.withdrawalSubsidyBalance, decimals), tokenLabel);
    }
  }
  meter.createGauge(Metrics.L1_OBSERVER_HEAD_BLOCK_AGE).record(Math.max(nowSeconds - Number(watch.blockTimestamp), 0));
  if (events.finalized) {
    meter
      .createGauge(Metrics.L1_OBSERVER_FINALIZED_BLOCK_AGE)
      .record(Math.max(nowSeconds - Number(events.finalized.timestamp), 0));
    const cursor = events.lastFinalizedBlock ?? events.finalized.number;
    meter
      .createGauge(Metrics.L1_OBSERVER_EVENT_SCAN_LAG)
      .record(Number(events.finalized.number > cursor ? events.finalized.number - cursor : 0n));
  }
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

function formatTokenAmount(amount: bigint, decimals: number): number {
  return Number(formatUnits(amount, decimals));
}
