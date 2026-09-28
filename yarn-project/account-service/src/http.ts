import { createLogger } from '@aztec/foundation/log';

import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { ZodError } from 'zod';

import type {
  AccountServiceOperation,
  AccountServiceOutcome,
  AccountServiceTelemetry,
} from './account_service_telemetry.js';
import { HttpError } from './http_error.js';
import { UpstreamError } from './upstream_error.js';

const log = createLogger('oxide:account-service:server');

type MeteredRequest = { operation: AccountServiceOperation; outcome?: AccountServiceOutcome };

/** The operation of each response that {@link post} handles, and its outcome once the handler settles. */
const meteredRequests = new WeakMap<Response, MeteredRequest>();

/** POSTs `path` on `router` as the metered `operation`: the result goes out as JSON, errors to {@link errorHandler}. */
export function post(
  router: Router,
  path: string,
  operation: AccountServiceOperation,
  handler: (body: unknown) => Promise<unknown>,
): void {
  router.post(path, (req: Request, res: Response, next: NextFunction) => {
    const request: MeteredRequest = { operation };
    meteredRequests.set(res, request);
    handler(req.body)
      .then(result => {
        request.outcome = 'success';
        res.json(result);
      })
      .catch(err => {
        request.outcome = requestOutcome(err);
        next(err);
      });
  });
}

/** Records each request that reached a {@link post} operation when its response closes. */
export function meterRequests(telemetry: AccountServiceTelemetry): RequestHandler {
  return (_req, res, next) => {
    const startedAt = performance.now();
    res.once('close', () => {
      const request = meteredRequests.get(res);
      if (request) {
        // A response that closes before it finishes lost its client.
        const outcome = res.writableFinished ? (request.outcome ?? 'internal_error') : 'client_aborted';
        telemetry.requestCompleted(request.operation, outcome, (performance.now() - startedAt) / 1000);
      }
    });
    next();
  };
}

/** The metric outcome of a failed request. It follows the same rules as the status that {@link errorHandler} sends. */
export function requestOutcome(err: unknown): AccountServiceOutcome {
  if (err instanceof ZodError || (err instanceof HttpError && err.status < 500)) {
    return 'invalid_request';
  }
  if (err instanceof UpstreamError) {
    return err.kind === 'rejected' ? 'upstream_rejected' : 'upstream_unavailable';
  }
  return 'internal_error';
}

/** Express error middleware: zod validation → 400, {@link HttpError} → its status, anything else → 500. */
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof ZodError) {
    res.status(400).json({ message: err.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
    return;
  }
  const status = err instanceof HttpError ? err.status : 500;
  if (status >= 500) {
    log.error(`server error: ${(err as Error).stack ?? (err as Error).message}`);
  }
  res.status(status).json({ message: (err as Error).message });
}
