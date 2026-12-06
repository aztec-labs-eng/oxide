import { createLogger } from '@aztec-labs/foundation/log';

import { initTelemetry } from '@oxide/telemetry';

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { createServer } from 'node:http';

import { ByteBudget } from './byte_budget.js';
import { intEnv, requireEnv } from './env.js';
import { Router } from './router.js';
import { RouterTelemetry } from './router_telemetry.js';
import { TargetRegistry } from './target_registry.js';

const log = createLogger('oxide:tee-router');

const HTTP_PORT = intEnv('OXIDE_ROUTER_HTTP_PORT', 8080, 1, 65535);
const REGISTRY_TABLE = requireEnv('OXIDE_ROUTER_REGISTRY_TABLE');
const DISCOVERY_INTERVAL_MS = intEnv('OXIDE_ROUTER_DISCOVERY_INTERVAL_MS', 10_000, 1000, 300_000);
const MAX_VIEW_AGE_MS = intEnv('OXIDE_ROUTER_MAX_VIEW_AGE_MS', 25_000, 1000, 600_000);
if (MAX_VIEW_AGE_MS < DISCOVERY_INTERVAL_MS) throw new Error('max registry view age must exceed poll interval');
// Above the host proxy's 180s cap so the proxy times out first and its 502 flows through.
const TIMEOUT_MS = intEnv('OXIDE_ROUTER_TIMEOUT_MS', 190_000, 1000, 600_000);
// A terminated host's IP black-holes SYNs; fail fast instead of stalling until the kernel gives up.
const CONNECT_TIMEOUT_MS = intEnv('OXIDE_ROUTER_CONNECT_TIMEOUT_MS', 10_000, 100, 60_000);
const IP_BUDGET_TABLE = requireEnv('OXIDE_ROUTER_IP_BUDGET_TABLE');
const IP_BUDGET_MB_PARAM = requireEnv('OXIDE_ROUTER_IP_BUDGET_MB_PARAM');
// Sized so the largest legal operation (~146 MB sealed) fits several times over.
const IP_BUDGET_DEFAULT_MB = 2048;
const IP_BUDGET_WINDOW_MS = intEnv('OXIDE_ROUTER_IP_BUDGET_WINDOW_MS', 3_600_000, 60_000, 86_400_000);
const IP_BUDGET_REFRESH_MS = 60_000;

// Bounded shutdown, inside the ECS 30 s container stop timeout: active connections get a drain window
// before they are force-closed, and the final telemetry flush gets a short deadline of its own.
const SHUTDOWN_DRAIN_MS = 10_000;
const TELEMETRY_STOP_MS = 5_000;

const MB = 1024 * 1024;

// Endpoint and version arrive through the standard OTel env vars set by the deploy
// (OTEL_EXPORTER_OTLP_METRICS_ENDPOINT, OTEL_RESOURCE_ATTRIBUTES=service.version=<v>). Locally nothing
// is set and telemetry is a no-op. The collector inserts the deployment environment.
// The fleet ID keeps the series of each fleet apart.
const FLEET_ID = process.env.OXIDE_FLEET_ID;
const telemetryClient = await initTelemetry({
  serviceName: 'oxide-tee-router',
  resourceAttributes: FLEET_ID ? { 'oxide.tee.fleet_id': FLEET_ID } : {},
});

const dynamodb = new DynamoDBClient({});
const budget = new ByteBudget(dynamodb, IP_BUDGET_TABLE, IP_BUDGET_DEFAULT_MB * MB, IP_BUDGET_WINDOW_MS);

const ssm = new SSMClient({});
const refreshLimit = async (): Promise<void> => {
  try {
    const { Parameter } = await ssm.send(new GetParameterCommand({ Name: IP_BUDGET_MB_PARAM }));
    const next = Number(Parameter?.Value);
    if (Number.isInteger(next) && next > 0) {
      budget.setLimitBytes(next * MB);
    }
  } catch {
    // Keep the last good value.
  }
};
void refreshLimit();
setInterval(() => void refreshLimit(), IP_BUDGET_REFRESH_MS).unref();

const telemetry = new RouterTelemetry(telemetryClient);
const registry = new TargetRegistry(dynamodb, REGISTRY_TABLE, DISCOVERY_INTERVAL_MS, MAX_VIEW_AGE_MS, telemetry);
telemetry.observeFleet(registry);
const router = new Router(registry, {
  timeoutMs: TIMEOUT_MS,
  connectTimeoutMs: CONNECT_TIMEOUT_MS,
  budget,
  telemetry,
});

const server = createServer((req, res) => void router.handle(req, res));

// One fetch before listening, so a task that comes up healthy already has a fleet view. If it fails
// the poll keeps retrying and /health reports unready until one succeeds.
await registry.start();

server.listen(HTTP_PORT, () => {
  log.info(`listening on :${HTTP_PORT} → ${REGISTRY_TABLE}`, {
    routable: registry.routable().length,
    discoveryIntervalMs: DISCOVERY_INTERVAL_MS,
    maxViewAgeMs: MAX_VIEW_AGE_MS,
  });
});
server.on('error', err => {
  log.error(`server error`, err);
  process.exit(1);
});

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  log.info(`${signal} received, draining`);
  registry.stop();
  const closed = new Promise<void>(resolve => server.close(() => resolve()));
  server.closeIdleConnections();
  const drainTimer = setTimeout(() => server.closeAllConnections(), SHUTDOWN_DRAIN_MS);
  await closed;
  clearTimeout(drainTimer);
  // stop() with a timeout so shutdown does not hang if the exporter stalls.
  await Promise.race([
    telemetryClient.stop(),
    new Promise<void>(resolve => setTimeout(resolve, TELEMETRY_STOP_MS).unref()),
  ]);
  process.exit(0);
};
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
