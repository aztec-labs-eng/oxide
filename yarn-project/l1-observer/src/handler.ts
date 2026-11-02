import { redactedHttp } from '@oxide/oxide-lib/redacted_http.js';
import { Attributes, Metrics, initTelemetry } from '@oxide/telemetry';

import { S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { type Address, type PublicClient, createPublicClient, formatGwei, formatUnits } from 'viem';

import { type NodesByLabel, connectManifestNodes } from './aztec_node.js';
import { type CheckOutcome, runCheck } from './checks.js';
import {
  type DeploymentManifest,
  type PortalTokens,
  defaultToken,
  readManifest,
  readPortalTokens,
} from './deployment_manifest.js';
import { type EventStateStore, type L1EventStats, SsmEventStateStore, updateEventStats } from './l1_events.js';
import { type L1Stats, type L1TokenBalances, type L1TokenStats, readL1Stats } from './l1_stats.js';
import { type ClaimFpcFeeCap, type L2FeesByLabel, readL2Fees } from './l2_fees.js';
import { type L2TipAgesByLabel, readL2Tips } from './l2_tips.js';
import { type MigrationFlow, type MigrationStatsByLabel, S3MigrationStore, updateMigrations } from './migrations.js';
import { type RelayerPrice, type RelayerPricesByLabel, readRelayerPrices } from './relayer_break_even.js';
import { S3SipaSweepStore } from './sipa_sweep_store.js';
import { type SipaSweepCheckConfig, type SipaSweepStatsByLabel, updateSipaSweeps } from './sipa_sweeps.js';
import { S3TrackedOperationStore } from './tracked_operation_store.js';
import {
  type TrackedOperationCheckConfig,
  type TrackedOperationStatsByLabel,
  updateTrackedOperations,
} from './tracked_operations.js';
import {
  type UnclaimedWithdrawalsByLabel,
  type WithdrawalCheckConfig,
  countUnmatched,
  deferClaims,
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
  const client = createPublicClient({ transport: redactedHttp(rpcUrl, { batch: true }) });
  const portalTokens = await readPortalTokens(client, manifest);
  const store = new SsmEventStateStore(config.stateParameter, ssm);
  const [stats, events, l2] = await Promise.all([
    readL1Stats(client, manifest, portalTokens),
    updateEventStats({ client, manifest, portalTokens, store }),
    runL2Checks({ client, manifest, portalTokens, env: process.env }),
  ]);
  await publishAndSaveEvents({ manifest, events, l2, store }, unmatched =>
    publishMetrics({
      stats,
      events,
      l2,
      unmatched,
      serviceVersion: config.serviceVersion,
      defaultToken: defaultToken(manifest),
    }),
  );
}

export async function publishAndSaveEvents(
  run: { manifest: DeploymentManifest; events: L1EventStats; l2: L2Checks; store: EventStateStore },
  publish: (unmatched: Map<string, number>) => Promise<void>,
): Promise<void> {
  const claims = [
    ...run.events.deferredClaims,
    ...run.events.claimedWithdrawals.map(claim => ({ ...claim, attempts: 0 })),
  ];
  const { counts, deferred } = countUnmatched(run.manifest, claims, {
    nodes: {
      connected: run.l2.nodes.value && new Set(run.l2.nodes.value.keys()),
      failed: new Set(run.l2.nodes.failedLabels),
    },
    withdrawals: run.l2.withdrawals.value ?? new Map(),
  });
  await publish(counts);
  if (run.events.scanned !== 'none' || run.events.deferredClaims.length > 0) {
    await run.store.save({ ...run.events, deferredClaims: deferClaims(deferred) });
  }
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
  sipaSweeps: CheckOutcome<SipaSweepStatsByLabel>;
  trackedOperations: CheckOutcome<TrackedOperationStatsByLabel>;
  fees: CheckOutcome<L2FeesByLabel>;
  relayerPrices: CheckOutcome<RelayerPricesByLabel>;
  migrations: CheckOutcome<MigrationStatsByLabel>;
}

async function runL2Checks(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  portalTokens: PortalTokens;
  env: NodeJS.ProcessEnv;
}): Promise<L2Checks> {
  const { client, manifest, portalTokens, env } = args;
  const nowSeconds = Math.floor(Date.now() / 1000);
  const l1Only = Promise.all([
    runCheck('relayer_break_even', () => readRelayerPrices({ client, manifest }), CHECK_TIMEOUT_MS),
    runMigrationCheck({ client, manifest, portalTokens, env }),
  ]).then(([relayerPrices, migrations]) => ({ relayerPrices, migrations }));
  const nodes = await runNodesCheck(manifest, env);
  const connected = nodes.value ?? new Map();
  const [tips, withdrawals, sipaSweeps, trackedOperations, fees] = await Promise.all([
    runCheck('l2_tips', () => readL2Tips(connected, nowSeconds), CHECK_TIMEOUT_MS),
    runCheck(
      'withdrawals',
      () => readUnclaimedWithdrawals({ client, manifest, nodes: connected, config: withdrawalConfig(env), nowSeconds }),
      CHECK_TIMEOUT_MS,
    ),
    runCheck(
      'sipa_sweeps',
      deadline =>
        updateSipaSweeps({
          client,
          manifest,
          nodes: connected,
          store: new S3SipaSweepStore(sipaStateLocation(env), s3),
          config: sipaSweepConfig(env),
          nowSeconds,
          deadline,
        }),
      CHECK_TIMEOUT_MS,
    ),
    runTrackedOperationCheck({ client, manifest, nodes: connected, env, nowSeconds }),
    runCheck('l2_fees', () => readL2Fees({ nodes: connected, claimFpc: claimFpcFeeCap(env) }), CHECK_TIMEOUT_MS),
  ]);
  return { nodes, tips, withdrawals, sipaSweeps, trackedOperations, fees, ...(await l1Only) };
}

function claimFpcFeeCap(env: NodeJS.ProcessEnv): ClaimFpcFeeCap | undefined {
  const name = 'OXIDE_L1_OBSERVER_CLAIM_FPC_MAX_FEE_PER_L2_GAS';
  const raw = env[name]?.trim();
  if (!raw) {
    return undefined;
  }
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${name} is not a positive integer: ${raw}`);
  }
  return { maxFeePerGas: BigInt(raw), feePadding: claimFpcFeePadding(env) };
}

function claimFpcFeePadding(env: NodeJS.ProcessEnv): number {
  const name = 'OXIDE_L1_OBSERVER_CLAIM_FPC_FEE_PADDING';
  const raw = env[name]?.trim();
  if (!raw) {
    return 1.5;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} is not a positive number: ${raw}`);
  }
  return value;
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

function runTrackedOperationCheck(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  nodes: NodesByLabel;
  env: NodeJS.ProcessEnv;
  nowSeconds: number;
}): Promise<CheckOutcome<TrackedOperationStatsByLabel>> {
  const { env, ...rest } = args;
  return runCheck(
    'tracked_operations',
    deadline =>
      updateTrackedOperations({
        ...rest,
        deadline,
        store: new S3TrackedOperationStore(trackedOperationStateLocation(env), s3),
        config: trackedOperationConfig(env),
      }),
    CHECK_TIMEOUT_MS,
  );
}

function trackedOperationConfig(env: NodeJS.ProcessEnv): TrackedOperationCheckConfig {
  return {
    stuckAfterSeconds: integerEnv(env, 'OXIDE_L1_OBSERVER_SWAP_ESCROW_STUCK_AFTER_SECONDS', 1_800),
    refundResimulateAfterSeconds: integerEnv(env, 'OXIDE_L1_OBSERVER_REFUND_RESIMULATE_AFTER_SECONDS', 3_600),
    rowTtlSeconds: integerEnv(env, 'OXIDE_L1_OBSERVER_TRACKED_OPERATION_ROW_TTL_SECONDS', 1_209_600),
    unfundedRowTtlSeconds: integerEnv(env, 'OXIDE_L1_OBSERVER_TRACKED_OPERATION_UNFUNDED_ROW_TTL_SECONDS', 14_400),
    lookbackBlocks: integerEnv(env, 'OXIDE_L1_OBSERVER_TRACKED_OPERATION_LOOKBACK_BLOCKS', 300),
  };
}

function trackedOperationStateLocation(env: NodeJS.ProcessEnv): { bucket: string; key: string } {
  return {
    bucket: requiredEnv(env, 'OXIDE_L1_OBSERVER_SIPA_STATE_BUCKET'),
    key: env.OXIDE_L1_OBSERVER_TRACKED_OPERATION_STATE_KEY?.trim() || 'l1-observer/tracked-operations.json',
  };
}

function runMigrationCheck(args: {
  client: PublicClient;
  manifest: DeploymentManifest;
  portalTokens: PortalTokens;
  env: NodeJS.ProcessEnv;
}): Promise<CheckOutcome<MigrationStatsByLabel>> {
  const { env, ...rest } = args;
  return runCheck(
    'migrations',
    deadline => updateMigrations({ ...rest, deadline, store: new S3MigrationStore(migrationStateLocation(env), s3) }),
    CHECK_TIMEOUT_MS,
  );
}

function migrationStateLocation(env: NodeJS.ProcessEnv): { bucket: string; key: string } {
  return {
    bucket: requiredEnv(env, 'OXIDE_L1_OBSERVER_SIPA_STATE_BUCKET'),
    key: env.OXIDE_L1_OBSERVER_MIGRATION_STATE_KEY?.trim() || 'l1-observer/migrations.json',
  };
}

function runNodesCheck(manifest: DeploymentManifest, env: NodeJS.ProcessEnv): Promise<CheckOutcome<NodesByLabel>> {
  return runCheck(
    'nodes',
    () =>
      connectManifestNodes(manifest, {
        ssm,
        secrets: secretsManager,
        deployParameterPrefix: requiredEnv(env, 'OXIDE_L1_OBSERVER_DEPLOY_PARAMETER_PREFIX'),
        apiKeySecretId: requiredEnv(env, 'OXIDE_L1_OBSERVER_AZTEC_NODE_API_KEY_SECRET_ID'),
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
  unmatched: Map<string, number>;
  serviceVersion: string;
  defaultToken: Address;
}): Promise<void> {
  const telemetry = await initTelemetry({ serviceName: SERVICE_NAME, serviceVersion: args.serviceVersion });
  const meter = telemetry.getMeter(SERVICE_NAME);
  recordSnapshotMetrics(meter, args.stats);
  recordEventMetrics(meter, { events: args.events, stats: args.stats, defaultToken: args.defaultToken });
  recordL2Metrics(meter, args.l2);
  for (const [label, unmatched] of args.unmatched) {
    meter.createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_UNMATCHED).record(unmatched, labelAttributes(label));
  }
  await telemetry.flush();
}

type Meter = ReturnType<Awaited<ReturnType<typeof initTelemetry>>['getMeter']>;

function recordSnapshotMetrics(meter: Meter, stats: L1Stats): void {
  meter.createGauge(Metrics.L1_OBSERVER_SIPA_DEPLOYED).record(stats.deployedSipaCount);
  meter.createGauge(Metrics.L1_OBSERVER_ACCOUNT_DEPLOYED).record(stats.deployedAccountCount);
  meter.createGauge(Metrics.L1_OBSERVER_PORTAL_FROZEN).record(stats.frozenPortalCount);
  if (stats.baseFeePerGas !== undefined) {
    meter.createGauge(Metrics.L1_OBSERVER_L1_BASE_FEE).record(Number(formatGwei(stats.baseFeePerGas)));
  }
  if (stats.maxPriorityFeePerGas !== undefined) {
    meter.createGauge(Metrics.L1_OBSERVER_L1_PRIORITY_FEE).record(Number(formatGwei(stats.maxPriorityFeePerGas)));
  }
  for (const token of stats.tokens) {
    const attributes = tokenMetricAttributes(token.symbol);
    recordBalances(token, (field, value) => meter.createGauge(TOKEN_BALANCE_METRICS[field]).record(value, attributes));
  }
  for (const token of stats.labels) {
    const attributes = { ...tokenMetricAttributes(token.symbol), ...labelAttributes(token.label) };
    recordBalances(token, (field, value) => meter.createGauge(LABEL_BALANCE_METRICS[field]).record(value, attributes));
  }
}

const TOKEN_BALANCE_METRICS = {
  portalBalance: Metrics.L1_OBSERVER_PORTAL_ESCROW_BALANCE,
  depositSubsidyBalance: Metrics.L1_OBSERVER_DEPOSIT_SUBSIDY_BALANCE,
  withdrawalSubsidyBalance: Metrics.L1_OBSERVER_WITHDRAWAL_SUBSIDY_BALANCE,
  proverSubsidyBalance: Metrics.L1_OBSERVER_PROVER_SUBSIDY_BALANCE,
  fpcFunderBalance: Metrics.L1_OBSERVER_FPC_FUNDER_BALANCE,
  fpcFunderBounty: Metrics.L1_OBSERVER_FPC_FUNDER_BOUNTY,
};

const LABEL_BALANCE_METRICS = {
  portalBalance: Metrics.L1_OBSERVER_LABEL_PORTAL_ESCROW_BALANCE,
  depositSubsidyBalance: Metrics.L1_OBSERVER_LABEL_DEPOSIT_SUBSIDY_BALANCE,
  withdrawalSubsidyBalance: Metrics.L1_OBSERVER_LABEL_WITHDRAWAL_SUBSIDY_BALANCE,
  proverSubsidyBalance: Metrics.L1_OBSERVER_LABEL_PROVER_SUBSIDY_BALANCE,
  fpcFunderBalance: Metrics.L1_OBSERVER_LABEL_FPC_FUNDER_BALANCE,
  fpcFunderBounty: Metrics.L1_OBSERVER_LABEL_FPC_FUNDER_BOUNTY,
};

function recordBalances(token: L1TokenStats, record: (field: keyof L1TokenBalances, value: number) => void): void {
  for (const field of Object.keys(TOKEN_BALANCE_METRICS) as (keyof L1TokenBalances)[]) {
    const amount = token[field];
    if (amount !== undefined) {
      record(field, formatTokenAmount(amount, token.decimals));
    }
  }
}

function recordEventMetrics(meter: Meter, args: { events: L1EventStats; stats: L1Stats; defaultToken: Address }): void {
  const { events, stats, defaultToken } = args;
  meter.createGauge(Metrics.L1_OBSERVER_DEPOSIT_COUNT).record(Number(events.depositCount));
  meter.createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_COUNT).record(Number(events.withdrawalCount));
  meter.createGauge(Metrics.L1_OBSERVER_REFUND_COUNT).record(Number(events.refundCount));
  meter.createGauge(Metrics.L1_OBSERVER_TIP_RELEASED_COUNT).record(Number(events.tipReleasedCount));
  meter.createGauge(Metrics.L1_OBSERVER_REGISTRATION_COUNT).record(Number(events.registrationCount));
  const token = tokenStats(stats, defaultToken);
  meter
    .createGauge(Metrics.L1_OBSERVER_REGISTRATION_FEES)
    .record(formatTokenAmount(events.registrationFees, token.decimals), tokenMetricAttributes(token.symbol));
  recordTokenEventVolumes(meter, token, {
    deposit: events.depositVolume,
    withdrawal: events.withdrawalVolume,
    refund: events.refundVolume,
    tipReleased: events.tipReleasedVolume,
  });
  for (const [address, volumes] of Object.entries(events.tokenVolumes)) {
    recordTokenEventVolumes(meter, tokenStats(stats, address as Address), volumes);
  }
  for (const { portal, label, token: address, amount } of events.escrowUnexplained) {
    const escrowToken = tokenStats(stats, address);
    meter
      .createGauge(Metrics.L1_OBSERVER_PORTAL_ESCROW_UNEXPLAINED)
      .record(formatTokenAmount(amount, escrowToken.decimals), {
        ...tokenMetricAttributes(escrowToken.symbol),
        ...labelAttributes(label),
        [Attributes.L1_OBSERVER_PORTAL.name]: portal,
      });
  }
}

function recordL2Metrics(meter: Meter, l2: L2Checks): void {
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
  recordWithdrawalMetrics(meter, l2);
  recordL2FeeMetrics(meter, l2);
  recordRelayerPriceMetrics(meter, l2);
  recordSipaSweepMetrics(meter, l2);
  recordTrackedOperationMetrics(meter, l2);
  recordMigrationMetrics(meter, l2);
  recordCheckFailures(meter, l2);
}

function recordWithdrawalMetrics(meter: Meter, l2: L2Checks): void {
  const gauges = [
    ['unclaimed', Metrics.L1_OBSERVER_WITHDRAWAL_UNCLAIMED, Metrics.L1_OBSERVER_WITHDRAWAL_UNCLAIMED_OLDEST_AGE],
    [
      'claimableUnclaimed',
      Metrics.L1_OBSERVER_WITHDRAWAL_CLAIMABLE_UNCLAIMED,
      Metrics.L1_OBSERVER_WITHDRAWAL_CLAIMABLE_UNCLAIMED_OLDEST_AGE,
    ],
    ['unproven', Metrics.L1_OBSERVER_WITHDRAWAL_UNPROVEN, Metrics.L1_OBSERVER_WITHDRAWAL_UNPROVEN_OLDEST_AGE],
  ] as const;
  for (const [label, withdrawals] of l2.withdrawals.value ?? []) {
    for (const [key, count, oldestAge] of gauges) {
      const value = withdrawals[key];
      if (value !== undefined) {
        meter.createGauge(count).record(value.count, labelAttributes(label));
        meter.createGauge(oldestAge).record(value.oldestAgeSeconds, labelAttributes(label));
      }
    }
  }
}

function recordL2FeeMetrics(meter: Meter, l2: L2Checks): void {
  for (const [label, fees] of l2.fees.value ?? []) {
    meter
      .createGauge(Metrics.L1_OBSERVER_L2_MIN_FEE_PER_MANA)
      .record(Number(fees.minFeePerMana), labelAttributes(label));
    if (fees.claimFpcFeeHeadroom !== undefined) {
      meter
        .createGauge(Metrics.L1_OBSERVER_CLAIM_FPC_FEE_HEADROOM)
        .record(fees.claimFpcFeeHeadroom, labelAttributes(label));
    }
  }
}

function recordRelayerPriceMetrics(meter: Meter, l2: L2Checks): void {
  for (const [label, prices] of l2.relayerPrices.value ?? []) {
    for (const price of prices) {
      const attributes = {
        ...labelAttributes(label),
        ...tokenMetricAttributes(price.tokenSymbol),
        [Attributes.L1_OBSERVER_OPERATION_KIND.name]: price.kind,
      };
      meter.createGauge(RELAYER_PRICE_METRICS[price.measure]).record(relayerPriceValue(price), attributes);
    }
  }
}

const RELAYER_PRICE_METRICS = {
  minTip: Metrics.L1_OBSERVER_RELAYER_MIN_TIP,
  breakEven: Metrics.L1_OBSERVER_RELAYER_BREAK_EVEN,
};

function relayerPriceValue(price: RelayerPrice): number {
  return price.measure === 'minTip'
    ? formatTokenAmount(price.value, price.tokenDecimals)
    : Number(formatGwei(price.value));
}

function recordTokenEventVolumes(
  meter: Meter,
  token: L1TokenStats,
  volumes: L1EventStats['tokenVolumes'][string],
): void {
  const attributes = tokenMetricAttributes(token.symbol);
  meter
    .createGauge(Metrics.L1_OBSERVER_DEPOSIT_VOLUME)
    .record(formatTokenAmount(volumes.deposit, token.decimals), attributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_WITHDRAWAL_VOLUME)
    .record(formatTokenAmount(volumes.withdrawal, token.decimals), attributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_REFUND_VOLUME)
    .record(formatTokenAmount(volumes.refund, token.decimals), attributes);
  meter
    .createGauge(Metrics.L1_OBSERVER_TIP_RELEASED_VOLUME)
    .record(formatTokenAmount(volumes.tipReleased, token.decimals), attributes);
}

function tokenStats(stats: L1Stats, address: Address): L1TokenStats {
  const token = stats.tokens.find(candidate => candidate.address === address);
  if (token === undefined) {
    throw new Error(`no token metadata was read for ${address}`);
  }
  return token;
}

function tokenMetricAttributes(symbol: string): { 'oxide.l1_observer.token_symbol': string } {
  return { [Attributes.L1_OBSERVER_TOKEN_SYMBOL.name]: symbol };
}

function recordSipaSweepMetrics(meter: Meter, l2: L2Checks): void {
  for (const [label, sweeps] of l2.sipaSweeps.value ?? []) {
    meter.createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_OPEN).record(sweeps.open, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_UNSWEPT).record(sweeps.unswept, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_DUST).record(sweeps.dust, labelAttributes(label));
    meter.createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_STRANDED).record(sweeps.stranded, labelAttributes(label));
    meter
      .createGauge(Metrics.L1_OBSERVER_SIPA_SWEEP_UNSWEPT_OLDEST_AGE)
      .record(sweeps.oldestUnsweptAgeSeconds, labelAttributes(label));
  }
}

const TRACKED_OPERATION_METRICS = {
  unexecuted: Metrics.L1_OBSERVER_SWAP_ESCROW_UNEXECUTED,
  oldestUnexecutedAgeSeconds: Metrics.L1_OBSERVER_SWAP_ESCROW_UNEXECUTED_OLDEST_AGE,
  capped: Metrics.L1_OBSERVER_SWAP_ESCROW_CAPPED,
  factories: Metrics.L1_OBSERVER_SWAP_ESCROW_FACTORIES,
  refundPending: Metrics.L1_OBSERVER_MIGRATION_REFUND_PENDING,
  refundPendingOldestAgeSeconds: Metrics.L1_OBSERVER_MIGRATION_REFUND_PENDING_OLDEST_AGE,
};

function recordTrackedOperationMetrics(meter: Meter, l2: L2Checks): void {
  for (const [label, stats] of l2.trackedOperations.value ?? []) {
    for (const [field, metric] of Object.entries(TRACKED_OPERATION_METRICS)) {
      meter.createGauge(metric).record(stats[field as keyof typeof stats], labelAttributes(label));
    }
  }
}

function recordMigrationMetrics(meter: Meter, l2: L2Checks): void {
  for (const [label, stats] of l2.migrations.value ?? []) {
    const flowAttributes = (flow: MigrationFlow) => ({
      ...labelAttributes(label),
      [Attributes.L1_OBSERVER_MIGRATION_FLOW.name]: flow,
    });
    for (const { flow, count } of stats.counts ?? []) {
      meter.createGauge(Metrics.L1_OBSERVER_MIGRATION_COUNT).record(count, flowAttributes(flow));
    }
    for (const volume of stats.volumes) {
      meter
        .createGauge(Metrics.L1_OBSERVER_MIGRATION_VOLUME)
        .record(volume.amount, { ...flowAttributes(volume.flow), ...tokenMetricAttributes(volume.symbol) });
    }
    for (const tip of stats.tips) {
      meter
        .createGauge(Metrics.L1_OBSERVER_MIGRATION_TIP_VOLUME)
        .record(tip.amount, { ...labelAttributes(label), ...tokenMetricAttributes(tip.symbol) });
    }
    for (const balance of stats.subsidyBalances) {
      meter
        .createGauge(Metrics.L1_OBSERVER_MIGRATION_SUBSIDY_BALANCE)
        .record(balance.amount, { ...labelAttributes(label), ...tokenMetricAttributes(balance.symbol) });
    }
    for (const balance of stats.sourcePortalBalances) {
      meter
        .createGauge(Metrics.L1_OBSERVER_MIGRATION_SOURCE_PORTAL_BALANCE)
        .record(balance.amount, { ...labelAttributes(label), ...tokenMetricAttributes(balance.symbol) });
    }
  }
}

function recordCheckFailures(meter: Meter, l2: L2Checks): void {
  const failed = meter.createCounter(Metrics.L1_OBSERVER_CHECK_FAILED);
  const outcomes = [
    l2.nodes,
    l2.tips,
    l2.withdrawals,
    l2.sipaSweeps,
    l2.trackedOperations,
    l2.fees,
    l2.relayerPrices,
    l2.migrations,
  ];
  for (const outcome of outcomes) {
    if (outcome.failed) {
      failed.add(1, { [Attributes.L1_OBSERVER_CHECK_NAME.name]: outcome.name });
    }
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
