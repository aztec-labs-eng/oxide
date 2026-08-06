import type { IncomingMessage, ServerResponse } from 'node:http';

/** Names the enclave a request is addressed to; forwarded responses echo it back. */
export const TEE_HEADER = 'x-oxide-tee';
/** Routing verdict on errors (tee-unknown | no-tee-routable | tee-unreachable). */
export const ERROR_HEADER = 'x-oxide-router-error';

// Mirrors the proxy's frame cap (4-byte header + payload): a protocol constant, not a knob.
export const MAX_BODY_BYTES = 160 * 1024 * 1024 + 4;

export function setCors(res: ServerResponse): void {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-expose-headers', `${TEE_HEADER}, ${ERROR_HEADER}, retry-after`);
}

export function send(res: ServerResponse, status: number, body: string | Buffer): void {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.statusCode = status;
  setCors(res);
  res.setHeader('content-length', String(buf.length));
  res.end(buf);
}

export function sendRoutingError(res: ServerResponse, status: number, code: string, detail: string): void {
  res.setHeader(ERROR_HEADER, code);
  send(res, status, `${code}: ${detail}\n`);
}

/** Forwards chunks unchanged, counting them into `received`; fails the stream past the frame cap. */
export function capped(received: { bytes: number }): (body: AsyncIterable<Buffer>) => AsyncGenerator<Buffer> {
  return async function* (body: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    for await (const chunk of body) {
      received.bytes += chunk.length;
      if (received.bytes > MAX_BODY_BYTES) {
        throw new Error(`request body too large: ${received.bytes} > ${MAX_BODY_BYTES}`);
      }
      yield chunk;
    }
  };
}

/** Trusted client IP: the last x-forwarded-for hop, the one the ALB appended — earlier entries are
 *  client-supplied. Local runs (no ALB) fall back to the socket peer. */
export function clientIpOf(req: IncomingMessage): string {
  const header = req.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header[header.length - 1] : header;
  const last = raw?.split(',').pop()?.trim();
  return last || req.socket.remoteAddress || 'unknown';
}
