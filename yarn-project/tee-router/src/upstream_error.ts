// Pure classification of forwarding failures: one table instead of overlapping catch branches, so
// every error maps to exactly one response, outcome, and failure-kind. Table-tested.
import { BodyTooLargeError } from './request_utils.js';
import type { RouterOutcome, UpstreamFailureKind } from './router_telemetry.js';

/** Thrown when the upstream socket does not connect within the connect timeout. */
export class ConnectTimeoutError extends Error {}

export interface UpstreamErrorContext {
  headersSent: boolean;
  responseDestroyed: boolean;
  clientGone: boolean;
  timedOut: boolean;
  /** Status already relayed to the client, meaningful only when headersSent. */
  sentStatus: number;
  timeoutMs: number;
}

export interface UpstreamErrorVerdict {
  /** `respond` answers the client; `destroy` drops a connection nothing can be sent on. */
  action: 'respond' | 'destroy';
  status: number;
  outcome: RouterOutcome;
  /** Set when the upstream exchange itself failed; undefined when only the client walked away. */
  failureKind: UpstreamFailureKind | undefined;
  /** Bounded detail for the response body; never logged at info level. */
  detail: string;
}

/** 499 is the "client closed the connection before a response" convention; the registry bounds the
 *  status attribute to 100-599, and no real response was written. */
const CLIENT_CLOSED_STATUS = 499;

export function classifyUpstreamError(err: unknown, ctx: UpstreamErrorContext): UpstreamErrorVerdict {
  const committed = ctx.headersSent || ctx.responseDestroyed;

  // A body that overflows the frame cap mid-stream is a client that understated content-length: answer
  // 413, not tee-unreachable. The upstream exchange was aborted by it, so the failure kind records it.
  if (err instanceof BodyTooLargeError && !committed) {
    return {
      action: 'respond',
      status: 413,
      outcome: 'request_too_large',
      failureKind: 'request_too_large',
      detail: err.message,
    };
  }
  if (committed) {
    // The response is already on the wire; nothing more can be sent. A gone client is its own doing;
    // anything else is the relay breaking mid-response.
    const status = ctx.headersSent ? ctx.sentStatus : CLIENT_CLOSED_STATUS;
    return ctx.clientGone
      ? { action: 'destroy', status, outcome: 'client_aborted', failureKind: undefined, detail: 'client closed' }
      : { action: 'destroy', status, outcome: 'tee_unreachable', failureKind: 'stream_error', detail: 'stream failed' };
  }
  if (ctx.clientGone) {
    return {
      action: 'destroy',
      status: CLIENT_CLOSED_STATUS,
      outcome: 'client_aborted',
      failureKind: undefined,
      detail: 'client closed',
    };
  }
  if (ctx.timedOut) {
    return {
      action: 'respond',
      status: 502,
      outcome: 'tee_unreachable',
      failureKind: 'request_timeout',
      detail: `timed out after ${ctx.timeoutMs}ms`,
    };
  }
  if (err instanceof ConnectTimeoutError) {
    return {
      action: 'respond',
      status: 502,
      outcome: 'tee_unreachable',
      failureKind: 'connect_timeout',
      detail: err.message,
    };
  }
  return {
    action: 'respond',
    status: 502,
    outcome: 'tee_unreachable',
    failureKind: 'connection_error',
    detail: (err as Error).message,
  };
}
