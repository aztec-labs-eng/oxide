import { createLogger } from '@aztec-labs/foundation/log';

import type { NextFunction, Request, Response, Router } from 'express';
import { ZodError } from 'zod';

import { HttpError } from './http_error.js';

const log = createLogger('oxide:account-service:server');

/** POSTs `path` on `router`, mapping the handler's result to a JSON response and funnelling errors to {@link errorHandler}. */
export function post(router: Router, path: string, handler: (body: unknown) => Promise<unknown>): void {
  router.post(path, (req: Request, res: Response, next: NextFunction) => {
    handler(req.body)
      .then(result => res.json(result))
      .catch(next);
  });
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
