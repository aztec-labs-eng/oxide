// Fleet-level HTTP router in front of the per-host tee-proxies. Like the host proxy it never
// decrypts anything — it only decides which host receives the bytes:
//
//   POST /rpc with x-oxide-tee: <eth address>   → the named enclave, draining or not (a sealed
//                                                 request only decrypts on the enclave it was
//                                                 sealed for). Unknown id → 404 tee-unknown.
//   POST /rpc without the header                 → next healthy non-draining enclave, round-robin.
//                                                 This is the load-balancing decision point: the
//                                                 attestation a client fetches here determines
//                                                 which enclave its sealed calls will name.
//   GET  /health                                 → ALB target health: 200 once discovery has produced
//                                                 a fleet view, 503 until then.
//
// The fleet view is a snapshot polled on a fixed interval, so request handling never calls AWS and an
// enclave registered within the last interval is not yet routable.
//
// Routing errors carry an `x-oxide-router-error` header (tee-unknown | no-tee-routable |
// tee-unreachable); clients treat any of them as "re-fetch attestation, re-seal, retry".
// Forwarded responses echo `x-oxide-tee` so callers can see who answered.
import { CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { ServiceDiscoveryClient } from '@aws-sdk/client-servicediscovery';
import { type IncomingMessage, type ServerResponse, createServer, request as httpRequest } from 'node:http';
import { pipeline } from 'node:stream/promises';

import { TargetRegistry, type TeeTarget } from './target_registry.js';

const HTTP_PORT = intEnv('OXIDE_ROUTER_HTTP_PORT', 8080, 1, 65535);
const NAMESPACE = requireEnv('OXIDE_ROUTER_CLOUDMAP_NAMESPACE');
const SERVICE = requireEnv('OXIDE_ROUTER_CLOUDMAP_SERVICE');
// How stale the fleet view can be. Prod's drain settle (deregisterSettleSeconds, env_profile.ts) must
// outlast it, or a router can still hand out a host that has already begun terminating.
const DISCOVERY_INTERVAL_MS = intEnv('OXIDE_ROUTER_DISCOVERY_INTERVAL_MS', 10_000, 1000, 300_000);
// Above the host proxy's 180s cap so the proxy times out first and its 502 flows through.
const TIMEOUT_MS = intEnv('OXIDE_ROUTER_TIMEOUT_MS', 190_000, 1000, 600_000);
// A terminated host's IP black-holes SYNs; fail fast instead of stalling until the kernel gives up.
const CONNECT_TIMEOUT_MS = intEnv('OXIDE_ROUTER_CONNECT_TIMEOUT_MS', 10_000, 100, 60_000);
// Mirrors the proxy's cap (one frame: 4-byte header + payload) so oversized bodies fail fast here.
const MAX_BODY_BYTES = 160 * 1024 * 1024 + 4;
// CloudWatch dimensions; metrics are skipped when unset (local runs).
const METRIC_ENV = process.env.OXIDE_ROUTER_METRIC_ENV;
const METRIC_VERSION = process.env.OXIDE_ROUTER_METRIC_VERSION;

const TEE_HEADER = 'x-oxide-tee';
const ERROR_HEADER = 'x-oxide-router-error';

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    throw new Error(`${name} is required`);
  }
  return v;
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${name} must be an integer in [${min}, ${max}], got ${JSON.stringify(raw)}`);
  }
  return v;
}

const registry = new TargetRegistry(new ServiceDiscoveryClient({}), NAMESPACE, SERVICE, DISCOVERY_INTERVAL_MS);
// Selection is round-robin; inFlight feeds only the CloudWatch load metrics.
const inFlight = new Map<string, number>();
let roundRobin = 0;

/** Uniform rotation. Cloud Map returns instances in varying order, so sort for a stable cycle. */
function pickRoundRobin(targets: TeeTarget[]): TeeTarget | undefined {
  if (targets.length === 0) {
    return undefined;
  }
  const pool = [...targets].sort((a, b) => a.teeAddress.localeCompare(b.teeAddress));
  return pool[roundRobin++ % pool.length];
}

function setCors(res: ServerResponse): void {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-expose-headers', `${TEE_HEADER}, ${ERROR_HEADER}`);
}

function send(res: ServerResponse, status: number, body: string | Buffer): void {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.statusCode = status;
  setCors(res);
  res.setHeader('content-length', String(buf.length));
  res.end(buf);
}

function sendRoutingError(res: ServerResponse, status: number, code: string, detail: string): void {
  res.setHeader(ERROR_HEADER, code);
  send(res, status, `${code}: ${detail}\n`);
}

/** Forwards chunks unchanged, failing the stream if the body outgrows what the enclave can frame. */
async function* capped(body: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error(`request body too large: ${total} > ${MAX_BODY_BYTES}`);
    }
    yield chunk;
  }
}

/** Streams one request to the target host's proxy and relays the response verbatim. */
async function forward(req: IncomingMessage, res: ServerResponse, target: TeeTarget): Promise<void> {
  const clientGone = new AbortController();
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([clientGone.signal, timeout]);
  res.once('close', () => clientGone.abort());

  inFlight.set(target.teeAddress, (inFlight.get(target.teeAddress) ?? 0) + 1);
  try {
    const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
      const out = httpRequest(
        {
          host: target.ip,
          port: target.port,
          path: '/rpc',
          method: 'POST',
          headers: { 'content-type': req.headers['content-type'] ?? 'application/octet-stream' },
          signal,
        },
        resolve,
      );
      out.once('error', reject);
      out.once('socket', socket => {
        if (!socket.connecting) {
          return;
        }
        const timer = setTimeout(
          () => out.destroy(new Error(`connect timeout after ${CONNECT_TIMEOUT_MS}ms`)),
          CONNECT_TIMEOUT_MS,
        );
        socket.once('connect', () => clearTimeout(timer));
        socket.once('close', () => clearTimeout(timer));
      });
      pipeline(req, capped, out, { signal }).catch(reject);
    });
    res.statusCode = upstream.statusCode ?? 502;
    setCors(res);
    res.setHeader('content-type', upstream.headers['content-type'] ?? 'application/octet-stream');
    res.setHeader(TEE_HEADER, target.teeAddress);
    await pipeline(upstream, res, { signal });
  } catch (err) {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    if (clientGone.signal.aborted) {
      res.destroy();
      return;
    }
    const detail = timeout.aborted ? `timed out after ${TIMEOUT_MS}ms` : (err as Error).message;
    sendRoutingError(res, 502, 'tee-unreachable', `${target.teeAddress} (${target.ip}): ${detail}`);
  } finally {
    const n = (inFlight.get(target.teeAddress) ?? 1) - 1;
    if (n <= 0) {
      inFlight.delete(target.teeAddress);
    } else {
      inFlight.set(target.teeAddress, n);
    }
  }
}

function routeRpc(req: IncomingMessage, res: ServerResponse): Promise<void> | void {
  // Before the first successful discovery every identity would look unknown; say so honestly instead,
  // so a client backs off to its own retry loop rather than spending attempts on a 404.
  if (!registry.ready()) {
    return sendRoutingError(res, 503, 'no-tee-routable', 'fleet view not yet available');
  }
  const header = req.headers[TEE_HEADER];
  const teeAddress = (Array.isArray(header) ? header[0] : header)?.toLowerCase();
  if (teeAddress) {
    const target = registry.resolve(teeAddress);
    if (!target) {
      return sendRoutingError(res, 404, 'tee-unknown', teeAddress);
    }
    return forward(req, res, target);
  }
  const target = pickRoundRobin(registry.routable());
  if (!target) {
    return sendRoutingError(res, 503, 'no-tee-routable', 'no healthy non-draining enclave in the fleet');
  }
  return forward(req, res, target);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === 'OPTIONS') {
    setCors(res);
    res.setHeader('access-control-allow-methods', 'GET, POST');
    res.setHeader('access-control-allow-headers', `content-type, ${TEE_HEADER}`);
    res.setHeader('access-control-max-age', '86400');
    return send(res, 204, '');
  }
  if (req.method === 'GET' && req.url === '/health') {
    // Gated on discovery so a task that cannot reach Cloud Map leaves the ALB instead of serving
    // errors. Readiness is "has ever fetched", so a blip does not evict a task with a usable view.
    return registry.ready() ? send(res, 200, 'OK\n') : send(res, 503, 'discovery not ready\n');
  }
  if (req.method !== 'POST' || req.url !== '/rpc') {
    return send(res, 404, 'not found\n');
  }
  await routeRpc(req, res);
}

// ── CloudWatch: fleet load for the ASG scaling alarms. Every router task publishes under the same
// [Env, Version] dimensions. InFlightRequests counts only this task's connections — aggregate with
// SUM; RoutableTargets is the whole fleet as each task sees it — aggregate with MAX (SUM double-counts
// per task). Per-enclave load = SUM(InFlightRequests) / MAX(RoutableTargets). TargetsAgeSeconds is
// how stale this task's view is: alarm on MAX above a few discovery intervals to catch stuck
// discovery, which is otherwise silent.
if (METRIC_ENV && METRIC_VERSION) {
  const cw = new CloudWatchClient({});
  const dims = [
    { Name: 'Env', Value: METRIC_ENV },
    { Name: 'Version', Value: METRIC_VERSION },
  ];
  const publish = async (): Promise<void> => {
    const total = [...inFlight.values()].reduce((a, b) => a + b, 0);
    const routable = registry.routable().length;
    await cw.send(
      new PutMetricDataCommand({
        Namespace: 'Oxide/TeeFleet',
        MetricData: [
          { MetricName: 'InFlightRequests', Dimensions: dims, Value: total, Unit: 'Count' },
          { MetricName: 'RoutableTargets', Dimensions: dims, Value: routable, Unit: 'Count' },
          {
            MetricName: 'TargetsAgeSeconds',
            Dimensions: dims,
            Value: registry.ageMs() / 1000,
            Unit: 'Seconds',
          },
        ],
      }),
    );
  };
  setInterval(
    () => void publish().catch(err => console.error('[oxide-tee router] metrics error:', err)),
    60_000,
  ).unref();
}

const server = createServer((req, res) => {
  void handle(req, res).catch(err => {
    try {
      send(res, 500, `internal error: ${(err as Error).message}\n`);
    } catch {
      // response already sent / socket closed
    }
  });
});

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
