// In-process URLs. Code under test dials a URL (viem's http transport, Aztec's JSON-RPC client and plain
// fetch all go through globalThis.fetch), so a routed origin answers from a handler in this process: no port is
// opened and nothing is left to close. A browser's requests reach the same handlers through `dispatch`.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { span } from './spans.js';

/** Answers one request in this process. */
export type HttpHandler = (request: Request) => Promise<Response>;
type JsonRpcHandler = (body: string) => Promise<{ status: number; body: string }>;

const routes = new Map<string, HttpHandler>();
let realFetch: typeof fetch | undefined;

function install() {
  if (realFetch) return;
  realFetch = globalThis.fetch;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const handler = routes.get(new URL(url).origin);
    if (!handler) return realFetch!(input, init);
    return handler(new Request(input, init));
  };
}

/** A JSON-RPC body handler as an {@link HttpHandler}. */
export const jsonRpcHandler =
  (handler: JsonRpcHandler): HttpHandler =>
  async request => {
    const reply = await handler(await request.text());
    return new Response(reply.body, {
      status: reply.status,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
    });
  };

/**
 * Routes a new origin, named after `name`, to a JSON-RPC `handler`, and returns it. With LIGHT_NODE_HTTP set the
 * origin is also served on a local port of its own, for a test that hands it to another process (which this
 * process's fetch does not reach); this process's own requests still take the route.
 */
export async function route(name: string, handler: JsonRpcHandler): Promise<string> {
  const timed: JsonRpcHandler = body => span(`rpc.${name}`, () => handler(body));
  const origin = process.env.LIGHT_NODE_HTTP
    ? await serve(timed)
    : `http://${name}-${Math.random().toString(16).slice(2, 10)}.lightnode.invalid`;
  routeOrigin(origin, jsonRpcHandler(timed));
  return origin;
}

/** `handler` on a local port the system picks; unreferenced, so it never holds the process open. */
async function serve(handler: JsonRpcHandler): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      void handler(Buffer.concat(chunks).toString('utf8')).then(
        reply => response.writeHead(reply.status, { 'content-type': 'application/json' }).end(reply.body),
        (err: unknown) => response.writeHead(500).end(String(err)),
      );
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Routes `origin` (one in-process service) to `handler`; returns the unroute. */
export function routeOrigin(origin: string, handler: HttpHandler): () => void {
  install();
  if (routes.has(origin)) throw new Error(`${origin} is already routed`);
  routes.set(origin, handler);
  return () => {
    if (routes.get(origin) === handler) routes.delete(origin);
  };
}

export const unroute = (origin: string) => routes.delete(origin);

/** The handler's answer to `request` when its origin is routed in this process, else undefined. */
export function dispatch(request: Request): Promise<Response> | undefined {
  return routes.get(new URL(request.url).origin)?.(request);
}
