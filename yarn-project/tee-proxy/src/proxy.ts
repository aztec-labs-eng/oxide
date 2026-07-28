// HTTP → TCP-loopback proxy. Sits between the public-facing HTTP endpoint and the enclave's
// framed-JSON listener. Pure passthrough — never decrypts anything, only moves bytes.
//
// Wire contract:
//   POST /rpc        body = framed enclave RPC bytes (4-byte BE length + JSON), one frame per
//                    request. Response body = one framed response.
//   GET  /health     200 OK (liveness; doesn't actually probe the enclave).
//   OPTIONS *        204, CORS preflight (browser POSTs of application/octet-stream always preflight).
//
// Every response carries `access-control-allow-origin: *` — the endpoint is already open to the world
// and payloads are HPKE-sealed, so any web origin may call it.
//
// Topology:
//   - Local dev: client → HTTP → proxy → TCP loopback → enclave (Node, port 5001).
//   - Production: client → HTTP → proxy → TCP loopback → socat (oxide-tee-vsock-bridge.service)
//                 → VSOCK → enclave. Node lacks native AF_VSOCK, so socat does the VSOCK leg.
//
// One TCP socket per HTTP request — same lifecycle the enclave's RPC server already expects.
// Runtime deps: zero. Just Node 24's built-in `http` and `net`.
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import * as net from 'node:net';

import { FrameReader, frame } from './framing.js';

const HTTP_PORT = parseInt(process.env.OXIDE_PROXY_HTTP_PORT ?? '8080', 10);
const TCP_HOST = process.env.OXIDE_PROXY_TCP_HOST ?? '127.0.0.1';
const TCP_PORT = parseInt(process.env.OXIDE_PROXY_TCP_PORT ?? '5001', 10);
// A max-size operation costs the enclave tens of seconds of verification; leave queueing headroom on top.
const REQUEST_TIMEOUT_MS = parseInt(process.env.OXIDE_PROXY_TIMEOUT_MS ?? '180000', 10);
// Matches the framing MAX_MESSAGE_SIZE: one framed request per body.
const MAX_BODY_BYTES = 160 * 1024 * 1024;

function connectToEnclave(): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: TCP_HOST, port: TCP_PORT }, () => resolve(sock));
    sock.once('error', err => reject(err));
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error(`request body too large: ${total} > ${MAX_BODY_BYTES}`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function forwardOne(reqBody: Buffer, clientRes: ServerResponse): Promise<Buffer> {
  const sock = await connectToEnclave();
  return await new Promise<Buffer>((resolve, reject) => {
    const reader = new FrameReader();
    // Every exit — response, error, timeout, either side closing — must settle the promise, or the
    // whole handler (body buffers included) leaks for good. Settling twice is a harmless no-op.
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      clientRes.removeListener('close', onClientClose);
      sock.destroy();
      fn();
    };
    const timer = setTimeout(
      () => settle(() => reject(new Error(`enclave RPC timed out after ${REQUEST_TIMEOUT_MS}ms`))),
      REQUEST_TIMEOUT_MS,
    );
    const onClientClose = () => settle(() => reject(new Error('client disconnected')));
    clientRes.once('close', onClientClose);

    sock.on('data', (chunk: Buffer) => {
      try {
        const frames = reader.push(chunk);
        if (frames.length > 0) {
          // Re-frame the inner JSON so the client sees the same wire format.
          settle(() => resolve(frame(frames[0])));
        }
      } catch (err) {
        settle(() => reject(err as Error));
      }
    });
    sock.once('error', err => settle(() => reject(err)));
    sock.once('close', () => settle(() => reject(new Error('enclave connection closed before response'))));
    // The HTTP body already carries a complete frame from the client; pass it through verbatim.
    sock.write(reqBody);
  });
}

function send(res: ServerResponse, status: number, body: string | Buffer): void {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.statusCode = status;
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('content-length', String(buf.length));
  res.end(buf);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === 'OPTIONS') {
    res.setHeader('access-control-allow-methods', 'GET, POST');
    res.setHeader('access-control-allow-headers', 'content-type');
    res.setHeader('access-control-max-age', '86400');
    return send(res, 204, '');
  }
  if (req.method === 'GET' && req.url === '/health') {
    return send(res, 200, 'OK\n');
  }
  if (req.method !== 'POST' || req.url !== '/rpc') {
    return send(res, 404, 'not found\n');
  }
  let body: Buffer;
  try {
    body = await readBody(req);
  } catch (err) {
    return send(res, 400, `bad request: ${(err as Error).message}\n`);
  }
  try {
    const respBytes = await forwardOne(body, res);
    res.setHeader('content-type', 'application/octet-stream');
    return send(res, 200, respBytes);
  } catch (err) {
    return send(res, 502, `proxy error: ${(err as Error).message}\n`);
  }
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

server.listen(HTTP_PORT, () => {
  console.log(`[oxide-tee proxy] listening on :${HTTP_PORT} → tcp ${TCP_HOST}:${TCP_PORT}`);
});
server.on('error', err => {
  console.error('[oxide-tee proxy] server error:', err);
  process.exit(1);
});
