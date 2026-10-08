// The runner side of the protocol: reads requests from stdin, runs one at a time, and writes each response to
// file descriptor 3.
import { createWriteStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

import {
  MAX_MESSAGE_BYTES,
  type MethodName,
  type Params,
  ProtocolError,
  RESPONSE_FD,
  type Result,
  encodeError,
  encodeResult,
  parseRequest,
  parseResult,
} from './protocol.js';

/** One handler for each method. The runner implements these with its own version's code. */
export type RunnerHandlers = { [M in MethodName]: (params: Params<M>) => Promise<Result<M>> };

export interface ServeOptions {
  input?: Readable;
  output?: Writable;
  log?: (message: string) => void;
}

/**
 * Serves `handlers` until a `shutdown` request completes, and then resolves. It rejects, and so the runner exits with
 * an error, on a malformed request, a failed shutdown, or an input that closes before `shutdown`. A failed handler
 * is not fatal: the runner answers with the error, and the host decides.
 */
export async function serveRunner(handlers: RunnerHandlers, opts: ServeOptions = {}): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? createWriteStream('', { fd: RESPONSE_FD });
  const log = opts.log ?? ((message: string) => process.stderr.write(`${message}\n`));
  const send = (line: string) =>
    new Promise<void>((resolve, reject) => output.write(`${line}\n`, err => (err ? reject(err) : resolve())));

  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (line.length > MAX_MESSAGE_BYTES) {
        throw new ProtocolError(`A request is longer than ${MAX_MESSAGE_BYTES} bytes`);
      }
      let request;
      try {
        request = parseRequest(line);
      } catch (err) {
        // The host sent something this runner does not understand. Answer, then stop: guessing is not safe.
        await send(encodeError(0, (err as Error).message));
        throw err;
      }
      const { id, method, params } = request;
      log(`migration-runner: ${method} (request ${id}) started`);
      const startedAt = Date.now();
      try {
        const handler = handlers[method] as (params: unknown) => Promise<unknown>;
        const result = parseResult(method, await handler(params));
        await send(encodeResult(id, result));
        log(`migration-runner: ${method} (request ${id}) done in ${Date.now() - startedAt} ms`);
      } catch (err) {
        const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
        log(`migration-runner: ${method} (request ${id}) failed: ${message}`);
        await send(encodeError(id, message));
        if (method === 'shutdown') {
          throw err;
        }
        continue;
      }
      if (method === 'shutdown') {
        return;
      }
    }
    throw new ProtocolError('The host closed the request stream before it sent shutdown');
  } finally {
    lines.close();
    await new Promise<void>(resolve => output.end(resolve));
  }
}
