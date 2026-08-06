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
// Every routable /rpc request spends its size from a per-client-IP ingress byte allowance
// (byte_budget.ts): no Content-Length → 411, over the frame cap → 413, exhausted → 429 + retry-after.
//
// Routing errors carry an `x-oxide-router-error` header (tee-unknown | no-tee-routable |
// tee-unreachable); clients treat any of them as "re-fetch attestation, re-seal, retry". Budget
// refusals deliberately do not: a retry cannot help until the window turns.
// Forwarded responses echo `x-oxide-tee` so callers can see who answered.
import { type CloudWatchClient, PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { type IncomingMessage, type ServerResponse, request as httpRequest } from 'node:http';
import { pipeline } from 'node:stream/promises';

import type { ByteBudget } from './byte_budget.js';
import { MAX_BODY_BYTES, TEE_HEADER, capped, clientIpOf, send, sendRoutingError, setCors } from './request_utils.js';
import type { TargetRegistry, TeeTarget } from './target_registry.js';

const METRICS_INTERVAL_MS = 60_000;

export interface RouterOptions {
  timeoutMs: number;
  connectTimeoutMs: number;
  budget: ByteBudget;
  metrics: { client: CloudWatchClient; envName: string; version: string };
}

export class Router {
  // inFlight feeds only the CloudWatch load metrics; selection is round-robin.
  private readonly inFlight = new Map<string, number>();
  private roundRobin = 0;
  // 429s since the last metrics publish; 411/413 are malformed, not refused.
  private budgetDenied = 0;
  private metricsTimer?: NodeJS.Timeout;

  constructor(
    private readonly registry: TargetRegistry,
    private readonly options: RouterOptions,
  ) {
    this.startMetrics();
  }

  /** Never rejects: failures answer 500. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.route(req, res);
    } catch (err) {
      try {
        send(res, 500, `internal error: ${(err as Error).message}\n`);
      } catch {
        // response already sent / socket closed
      }
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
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
      return this.registry.ready() ? send(res, 200, 'OK\n') : send(res, 503, 'discovery not ready\n');
    }
    if (req.method !== 'POST' || req.url !== '/rpc') {
      return send(res, 404, 'not found\n');
    }
    await this.routeRpc(req, res);
  }

  private async routeRpc(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Before the first successful discovery every identity would look unknown; say so honestly
    // instead, so a client backs off to its own retry loop rather than spending attempts on a 404.
    if (!this.registry.ready()) {
      return sendRoutingError(res, 503, 'no-tee-routable', 'fleet view not yet available');
    }
    const header = req.headers[TEE_HEADER];
    const teeAddress = (Array.isArray(header) ? header[0] : header)?.toLowerCase();
    let target: TeeTarget;
    if (teeAddress) {
      const resolved = this.registry.resolve(teeAddress);
      if (!resolved) {
        return sendRoutingError(res, 404, 'tee-unknown', teeAddress);
      }
      target = resolved;
    } else {
      const picked = this.pickRoundRobin(this.registry.routable());
      if (!picked) {
        return sendRoutingError(res, 503, 'no-tee-routable', 'no healthy non-draining enclave in the fleet');
      }
      target = picked;
    }
    const settle = await this.admitByBudget(req, res);
    if (!settle) {
      return;
    }
    return this.forward(req, res, target, settle);
  }

  /** Reserves the declared size before the body is read (backpressure holds it in the TCP window).
   *  Returns the settle hook, or undefined after answering the request itself. */
  private async admitByBudget(req: IncomingMessage, res: ServerResponse): Promise<((n: number) => void) | undefined> {
    const declaredRaw = req.headers['content-length'];
    if (declaredRaw === undefined) {
      // Legitimate clients buffer the whole frame, so a length is always declared; chunked is hand-rolled.
      send(res, 411, 'content-length required\n');
      return undefined;
    }
    // Node's parser already 400s malformed lengths; guard the arithmetic anyway.
    const declared = Number(declaredRaw);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      send(res, 411, 'content-length required\n');
      return undefined;
    }
    if (declared > MAX_BODY_BYTES) {
      send(res, 413, `request body too large: ${declared} > ${MAX_BODY_BYTES}\n`);
      return undefined;
    }
    const result = await this.options.budget.reserve(clientIpOf(req), declared);
    if (!result.allowed) {
      this.budgetDenied++;
      res.setHeader('retry-after', String(result.retryAfterSeconds));
      send(res, 429, `ip byte budget exhausted; retry after ${result.retryAfterSeconds}s\n`);
      return undefined;
    }
    return result.settle;
  }

  /** Streams one request to the target host's proxy and relays the response verbatim. `settle`
   *  receives the streamed request-byte count once the exchange ends, however it ends. */
  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    target: TeeTarget,
    settle: (actualBytes: number) => void,
  ): Promise<void> {
    const clientGone = new AbortController();
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = AbortSignal.any([clientGone.signal, timeout]);
    res.once('close', () => clientGone.abort());

    const received = { bytes: 0 };
    this.inFlight.set(target.teeAddress, (this.inFlight.get(target.teeAddress) ?? 0) + 1);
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
            () => out.destroy(new Error(`connect timeout after ${this.options.connectTimeoutMs}ms`)),
            this.options.connectTimeoutMs,
          );
          socket.once('connect', () => clearTimeout(timer));
          socket.once('close', () => clearTimeout(timer));
        });
        pipeline(req, capped(received), out, { signal }).catch(reject);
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
      const detail = timeout.aborted ? `timed out after ${this.options.timeoutMs}ms` : (err as Error).message;
      sendRoutingError(res, 502, 'tee-unreachable', `${target.teeAddress} (${target.ip}): ${detail}`);
    } finally {
      // Settles on every outcome: aborts refund what never arrived.
      settle(received.bytes);
      const n = (this.inFlight.get(target.teeAddress) ?? 1) - 1;
      if (n <= 0) {
        this.inFlight.delete(target.teeAddress);
      } else {
        this.inFlight.set(target.teeAddress, n);
      }
    }
  }

  /** Uniform rotation. Cloud Map returns instances in varying order, so sort for a stable cycle. */
  private pickRoundRobin(targets: TeeTarget[]): TeeTarget | undefined {
    if (targets.length === 0) {
      return undefined;
    }
    const pool = [...targets].sort((a, b) => a.teeAddress.localeCompare(b.teeAddress));
    return pool[this.roundRobin++ % pool.length];
  }

  // Fleet load for the ASG scaling alarms. Every router task publishes under the same [Env, Version]
  // dimensions. InFlightRequests counts only this task's connections — aggregate with SUM;
  // RoutableTargets is the whole fleet as each task sees it — aggregate with MAX (SUM double-counts
  // per task). Per-enclave load = SUM(InFlightRequests) / MAX(RoutableTargets). TargetsAgeSeconds is
  // how stale this task's view is: alarm on MAX above a few discovery intervals to catch stuck
  // discovery, which is otherwise silent. IpBudgetDenied is this task's 429s since the last publish —
  // aggregate with SUM.
  private startMetrics(): void {
    const metrics = this.options.metrics;
    const dims = [
      { Name: 'Env', Value: metrics.envName },
      { Name: 'Version', Value: metrics.version },
    ];
    const publish = async (): Promise<void> => {
      const total = [...this.inFlight.values()].reduce((a, b) => a + b, 0);
      const routable = this.registry.routable().length;
      const denied = this.budgetDenied;
      this.budgetDenied = 0;
      await metrics.client.send(
        new PutMetricDataCommand({
          Namespace: 'Oxide/TeeFleet',
          MetricData: [
            { MetricName: 'InFlightRequests', Dimensions: dims, Value: total, Unit: 'Count' },
            { MetricName: 'RoutableTargets', Dimensions: dims, Value: routable, Unit: 'Count' },
            {
              MetricName: 'TargetsAgeSeconds',
              Dimensions: dims,
              Value: this.registry.ageMs() / 1000,
              Unit: 'Seconds',
            },
            { MetricName: 'IpBudgetDenied', Dimensions: dims, Value: denied, Unit: 'Count' },
          ],
        }),
      );
    };
    this.metricsTimer = setInterval(
      () => void publish().catch(err => console.error('[oxide-tee router] metrics error:', err)),
      METRICS_INTERVAL_MS,
    );
    this.metricsTimer.unref();
  }
}
