import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { createServer } from 'node:http';

import { ByteBudget } from './byte_budget.js';
import { intEnv, requireEnv } from './env.js';
import { Router } from './router.js';
import { TargetRegistry } from './target_registry.js';

const HTTP_PORT = intEnv('OXIDE_ROUTER_HTTP_PORT', 8080, 1, 65535);
const NAMESPACE = requireEnv('OXIDE_ROUTER_CLOUDMAP_NAMESPACE');
const SERVICE = requireEnv('OXIDE_ROUTER_CLOUDMAP_SERVICE');
// How stale the fleet view can be. Prod's drain settle (deregisterSettleSeconds, deployment_env_profile.ts) must
// outlast it, or a router can still hand out a host that has already begun terminating.
const DISCOVERY_INTERVAL_MS = intEnv('OXIDE_ROUTER_DISCOVERY_INTERVAL_MS', 10_000, 1000, 300_000);
// Above the host proxy's 180s cap so the proxy times out first and its 502 flows through.
const TIMEOUT_MS = intEnv('OXIDE_ROUTER_TIMEOUT_MS', 190_000, 1000, 600_000);
// A terminated host's IP black-holes SYNs; fail fast instead of stalling until the kernel gives up.
const CONNECT_TIMEOUT_MS = intEnv('OXIDE_ROUTER_CONNECT_TIMEOUT_MS', 10_000, 100, 60_000);
const METRIC_DEPLOYMENT_ENV = requireEnv('OXIDE_ROUTER_METRIC_DEPLOYMENT_ENV');
const METRIC_VERSION = requireEnv('OXIDE_ROUTER_METRIC_VERSION');
const IP_BUDGET_TABLE = requireEnv('OXIDE_ROUTER_IP_BUDGET_TABLE');
const IP_BUDGET_MB_PARAM = requireEnv('OXIDE_ROUTER_IP_BUDGET_MB_PARAM');
// Sized so the largest legal operation (~146 MB sealed) fits several times over.
const IP_BUDGET_DEFAULT_MB = 2048;
const IP_BUDGET_WINDOW_MS = intEnv('OXIDE_ROUTER_IP_BUDGET_WINDOW_MS', 3_600_000, 60_000, 86_400_000);
const IP_BUDGET_REFRESH_MS = 60_000;

const MB = 1024 * 1024;

const budget = new ByteBudget(new DynamoDBClient({}), IP_BUDGET_TABLE, IP_BUDGET_DEFAULT_MB * MB, IP_BUDGET_WINDOW_MS);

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

const registry = new TargetRegistry(new ServiceDiscoveryClient({}), NAMESPACE, SERVICE, DISCOVERY_INTERVAL_MS);
const router = new Router(registry, {
  timeoutMs: TIMEOUT_MS,
  connectTimeoutMs: CONNECT_TIMEOUT_MS,
  budget,
  metrics: { client: new CloudWatchClient({}), deploymentEnvName: METRIC_DEPLOYMENT_ENV, version: METRIC_VERSION },
});

const server = createServer((req, res) => void router.handle(req, res));

// One fetch before listening, so a task that comes up healthy already has a fleet view. If it fails
// the poll keeps retrying and /health reports unready until one succeeds.
await registry.start();

server.listen(HTTP_PORT, () => {
  console.log(
    `[oxide-tee router] listening on :${HTTP_PORT} → ${NAMESPACE}/${SERVICE} ` +
      `(${registry.routable().length} routable, discovery every ${DISCOVERY_INTERVAL_MS}ms)`,
  );
});
server.on('error', err => {
  console.error('[oxide-tee router] server error:', err);
  process.exit(1);
});
