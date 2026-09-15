import { createNamespacedSafeJsonRpcServer, startHttpRpcServer } from '@aztec/foundation/json-rpc/server';
import { sleep } from '@aztec/foundation/sleep';
import { type AztecNode, AztecNodeApiSchema } from '@aztec/stdlib/interfaces/client';

import type { SimulatedChain } from './simulated_chain.js';

/** The largest number of calls inside any half-open 60 s window that starts at a call. */
export function maxCallsInAnyMinute(calls: NodeCall[]): number {
  const at = calls.map(call => call.at).sort((a, b) => a - b);
  let max = 0;
  let tail = 0;
  for (let head = 0; head < at.length; head++) {
    while (at[tail] < at[head] - 59_999) {
      tail++;
    }
    max = Math.max(max, head - tail + 1);
  }
  return max;
}

export interface NodeCall {
  method: string;
  at: number;
}

export type NodeFault = 'ok' | 'rate-limit' | 'server-error';

export interface NodeRequest {
  methods: string[];
  index: number;
}

export interface NodeServerPolicy {
  latencyMs?: number;
  fault?: (request: NodeRequest) => NodeFault;
}

export interface CountingNodeServer {
  url: string;
  calls: NodeCall[];
  stop(): Promise<void>;
}

export const RATE_LIMIT_MESSAGE = 'API rate limit exceeded';
const MAX_BODY_BYTES = 50 * 1024 * 1024;

export async function startCountingNodeServer(
  chain: SimulatedChain,
  policy: NodeServerPolicy = {},
): Promise<CountingNodeServer> {
  const calls: NodeCall[] = [];
  let requests = 0;
  const record: NonNullable<
    NonNullable<Parameters<typeof createNamespacedSafeJsonRpcServer>[1]>['middlewares']
  >[number] = async (ctx, next) => {
    const at = Date.now();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of ctx.req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        ctx.status = 413;
        ctx.body = { message: 'request body too large' };
        return;
      }
      chunks.push(chunk);
    }
    let body: { method?: unknown } | { method?: unknown }[];
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      ctx.status = 400;
      ctx.body = { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null };
      return;
    }
    (ctx.request as { body?: unknown }).body = body;
    const items = Array.isArray(body) ? body : [body];
    const methods = items.map(item =>
      (typeof item?.method === 'string' ? item.method : 'unknown').replace(/^aztec_/, ''),
    );
    for (const method of methods) {
      calls.push({ method, at });
    }
    const fault = policy.fault?.({ methods, index: requests++ }) ?? 'ok';
    if (policy.latencyMs) {
      await sleep(policy.latencyMs);
    }
    if (fault === 'rate-limit') {
      ctx.status = 429;
      ctx.body = { message: RATE_LIMIT_MESSAGE };
      return;
    }
    if (fault === 'server-error') {
      ctx.status = 500;
      ctx.body = { message: 'simulated server error' };
      return;
    }
    await next();
  };
  const rpc = createNamespacedSafeJsonRpcServer(
    { aztec: [chain as unknown as AztecNode, AztecNodeApiSchema] },
    { middlewares: [record], maxBodySizeBytes: `${MAX_BODY_BYTES}b` },
  );
  const server = await startHttpRpcServer(rpc, { host: '127.0.0.1', port: 0 });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    stop: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err?: Error) => (err ? reject(err) : resolve()));
      }),
  };
}
