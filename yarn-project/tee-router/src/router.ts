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
// (byte_budget.ts): no Content-Length → 411, over the frame cap → 413, exhausted → 429.
//
// Routing errors carry an `x-oxide-router-error` header (tee-unknown | no-tee-routable |
// tee-unreachable); clients treat any of them as "re-fetch attestation, re-seal, retry". Budget
// refusals deliberately do not: a retry cannot help until the window turns.
// Forwarded responses echo `x-oxide-tee` so callers can see who answered.
//
// Observability: handle() records exactly one request metric and one completion log per request
// (router_telemetry.ts owns the instruments). Every response carries an `x-request-id`; the ID lives
// in logs only, never in metric attributes or the sealed body.
import { createLogger } from '@aztec/foundation/log';

import { type IncomingMessage, type ServerResponse, request as httpRequest } from 'node:http';
import { pipeline } from 'node:stream/promises';

import type { ByteBudget } from './byte_budget.js';
import {
  MAX_BODY_BYTES,
  REQUEST_ID_HEADER,
  TEE_HEADER,
  capped,
  clientIpOf,
  requestIdOf,
  routeOf,
  send,
  sendRoutingError,
  setCors,
  setRequestIdHeader,
} from './request_utils.js';
import type { RequestResult, RouterTelemetry } from './router_telemetry.js';
import type { TargetRegistry, TeeTarget } from './target_registry.js';
import { ConnectTimeoutError, classifyUpstreamError } from './upstream_error.js';

const log = createLogger('oxide:tee-router');

export interface RouterOptions {
  timeoutMs: number;
  connectTimeoutMs: number;
  budget: ByteBudget;
  telemetry: RouterTelemetry;
}

type AdmitResult = { settle: (actualBytes: number) => void } | { refused: RequestResult };

export class Router {
  private roundRobin = 0;

  constructor(
    private readonly registry: TargetRegistry,
    private readonly options: RouterOptions,
  ) {}

  /** Never rejects: failures answer 500. Records the request metric and (for /rpc) the completion log
   *  exactly once, whatever path the request took. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const route = routeOf(req);
    const requestId = requestIdOf(req);
    setRequestIdHeader(res, requestId);
    const startedAtMs = performance.now();
    this.options.telemetry.requestStarted(route);
    let result: RequestResult;
    try {
      result = await this.route(req, res, route, requestId);
    } catch (err) {
      try {
        send(res, 500, `internal error: ${(err as Error).message}\n`);
      } catch {
        // response already sent / socket closed
      }
      log.error(`request failed`, err, { requestId });
      result = { route, status: 500, outcome: 'internal_error' };
    }
    const durationMs = performance.now() - startedAtMs;
    this.options.telemetry.requestCompleted(result, durationMs / 1000);
    if (route === '/rpc') {
      log.info(`request completed`, {
        requestId,
        status: result.status,
        outcome: result.outcome,
        durationMs: Math.round(durationMs),
      });
    }
  }

  private async route(
    req: IncomingMessage,
    res: ServerResponse,
    route: RequestResult['route'],
    requestId: string,
  ): Promise<RequestResult> {
    if (req.method === 'OPTIONS') {
      setCors(res);
      res.setHeader('access-control-allow-methods', 'GET, POST');
      res.setHeader('access-control-allow-headers', `content-type, ${TEE_HEADER}, ${REQUEST_ID_HEADER}`);
      res.setHeader('access-control-max-age', '86400');
      send(res, 204, '');
      return { route, status: 204, outcome: 'success' };
    }
    if (route === '/health') {
      // Gated on discovery so a task that cannot reach Cloud Map leaves the ALB instead of serving
      // errors. Readiness is "has ever fetched", so a blip does not evict a task with a usable view.
      if (this.registry.ready()) {
        send(res, 200, 'OK\n');
        return { route, status: 200, outcome: 'success' };
      }
      send(res, 503, 'discovery not ready\n');
      return { route, status: 503, outcome: 'no_tee_routable' };
    }
    if (route !== '/rpc') {
      send(res, 404, 'not found\n');
      return { route, status: 404, outcome: 'invalid_request' };
    }
    return await this.routeRpc(req, res, requestId);
  }

  private async routeRpc(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<RequestResult> {
    const route = '/rpc' as const;
    // Before the first successful discovery every identity would look unknown; say so honestly
    // instead, so a client backs off to its own retry loop rather than spending attempts on a 404.
    if (!this.registry.ready()) {
      sendRoutingError(res, 503, 'no-tee-routable', 'fleet view not yet available');
      return { route, status: 503, outcome: 'no_tee_routable' };
    }
    const header = req.headers[TEE_HEADER];
    const teeAddress = (Array.isArray(header) ? header[0] : header)?.toLowerCase();
    let target: TeeTarget;
    if (teeAddress) {
      const resolved = this.registry.resolve(teeAddress);
      if (!resolved) {
        sendRoutingError(res, 404, 'tee-unknown', teeAddress);
        return { route, status: 404, outcome: 'tee_unknown' };
      }
      target = resolved;
    } else {
      const picked = this.pickRoundRobin(this.registry.routable());
      if (!picked) {
        sendRoutingError(res, 503, 'no-tee-routable', 'no healthy non-draining enclave in the fleet');
        return { route, status: 503, outcome: 'no_tee_routable' };
      }
      target = picked;
    }
    const admitted = await this.admitByBudget(req, res);
    if ('refused' in admitted) {
      return admitted.refused;
    }
    return this.forward(req, res, target, admitted.settle, requestId);
  }

  /** Reserves the declared size before the body is read (backpressure holds it in the TCP window).
   *  Returns the settle hook, or the refusal it already answered. */
  private async admitByBudget(req: IncomingMessage, res: ServerResponse): Promise<AdmitResult> {
    const route = '/rpc' as const;
    const declaredRaw = req.headers['content-length'];
    if (declaredRaw === undefined) {
      // Legitimate clients buffer the whole frame, so a length is always declared; chunked is hand-rolled.
      send(res, 411, 'content-length required\n');
      return { refused: { route, status: 411, outcome: 'invalid_request' } };
    }
    // Node's parser already 400s malformed lengths; guard the arithmetic anyway.
    const declared = Number(declaredRaw);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      send(res, 411, 'content-length required\n');
      return { refused: { route, status: 411, outcome: 'invalid_request' } };
    }
    if (declared > MAX_BODY_BYTES) {
      send(res, 413, `request body too large: ${declared} > ${MAX_BODY_BYTES}\n`);
      return { refused: { route, status: 413, outcome: 'request_too_large' } };
    }
    const result = await this.options.budget.reserve(clientIpOf(req), declared);
    if (!result.allowed) {
      // Deliberately terse: the mechanism and the window timing are nobody's business but ours.
      send(res, 429, 'too many requests\n');
      return { refused: { route, status: 429, outcome: 'budget_denied' } };
    }
    return { settle: result.settle };
  }

  /** Streams one request to the target host's proxy and relays the response verbatim. `settle`
   *  receives the streamed request-byte count once the exchange ends, however it ends. */
  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    target: TeeTarget,
    settle: (actualBytes: number) => void,
    requestId: string,
  ): Promise<RequestResult> {
    const route = '/rpc' as const;
    const clientGone = new AbortController();
    const timeout = AbortSignal.timeout(this.options.timeoutMs);
    const signal = AbortSignal.any([clientGone.signal, timeout]);
    // 'close' also fires after normal completion (and this listener runs before pipeline's own, so an
    // unconditional abort would fail every successful relay); only a response that never finished
    // means the client went away.
    res.once('close', () => {
      if (!res.writableFinished) {
        clientGone.abort();
      }
    });

    const received = { bytes: 0 };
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
            () => out.destroy(new ConnectTimeoutError(`connect timeout after ${this.options.connectTimeoutMs}ms`)),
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
      return { route, status: res.statusCode, outcome: 'success' };
    } catch (err) {
      const verdict = classifyUpstreamError(err, {
        headersSent: res.headersSent,
        responseDestroyed: res.destroyed,
        clientGone: clientGone.signal.aborted,
        timedOut: timeout.aborted,
        sentStatus: res.statusCode,
        timeoutMs: this.options.timeoutMs,
      });
      if (verdict.failureKind) {
        this.options.telemetry.upstreamFailed(verdict.failureKind);
        // The reviewed exception to identity-free logs, documented in the @oxide/telemetry README:
        // which enclave failed is the actionable fact, and the error path is low-volume. teeAddress
        // stays out of the per-request completion log.
        log.warn(`upstream failure`, { requestId, teeAddress: target.teeAddress, kind: verdict.failureKind });
      }
      if (verdict.action === 'destroy') {
        res.destroy();
      } else if (verdict.outcome === 'request_too_large') {
        send(res, verdict.status, `${verdict.detail}\n`);
      } else {
        sendRoutingError(
          res,
          verdict.status,
          'tee-unreachable',
          `${target.teeAddress} (${target.ip}): ${verdict.detail}`,
        );
      }
      return { route, status: verdict.status, outcome: verdict.outcome };
    } finally {
      // Settles on every outcome: aborts refund what never arrived.
      settle(received.bytes);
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
}
