import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { createLogger } from '@aztec-labs/foundation/log';

const log = createLogger('oxide:resilient-node');

const MAX_ATTEMPTS = 12;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 15_000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A node read is safe to wrap iff it is an idempotent query — every `get*` / `simulate*` method on
 * the node is a pure read, so retrying it on a transient transport failure can never double-apply an
 * effect. `sendTx` (and anything else) is left untouched.
 */
function isIdempotentRead(name: string): boolean {
  return name.startsWith('get') || name.startsWith('simulate');
}

/**
 * Whether an error from an idempotent node read is a transient transport/gateway failure (safe to
 * retry). A *reverted* tx is reported through a returned receipt (`hasExecutionSucceeded() === false`),
 * never through a throw, so any throw out of these reads is infra-level — retrying it cannot mask a
 * real revert. Non-transient errors still surface immediately.
 */
function isTransient(err: unknown): boolean {
  const e = err as { message?: string; cause?: { message?: string }; code?: string | number };
  const haystack = `${e?.message ?? err} ${e?.cause?.message ?? ''} ${e?.code ?? ''}`.toLowerCase();
  // The haystack holds the node URL and the body, so a rate limit can match a needle below by
  // accident. The node transport already waits for one; a second wait would multiply the attempts.
  if (/^error 429 from server /i.test(e?.message ?? '')) {
    return false;
  }
  return [
    'bad gateway', // 502
    'service unavailable', // 503
    'gateway time', // 504 (gateway timeout)
    ' 502',
    ' 503',
    ' 504',
    'fetch failed',
    'econnreset',
    'econnrefused',
    'etimedout',
    'socket hang up',
    'network',
    'terminated',
    'timeout',
  ].some(needle => haystack.includes(needle));
}

/**
 * Wrap an {@link AztecNode} so the idempotent reads used inside aztec.js's polling loops survive
 * transient RPC failures — notably the public testnet's intermittent `502 Bad Gateway`.
 *
 * aztec.js's `retryUntil` (used by `waitForTx` and `waitForL1ToL2MessageReady`) only retries when its
 * predicate *returns* a falsy value; a *thrown* read error propagates straight out and aborts the
 * whole wait, even though the operation usually succeeded and the next poll would have observed it.
 * This proxy adds a bounded retry-on-throw around every `get*` / `simulate*` read, so one gateway
 * blip no longer fails an otherwise-green deploy. The same node is handed to the wallet, so its
 * internal `waitForTx` becomes resilient too.
 *
 * Workaround for aztecprotocol/aztec-packages#23546; drop it once the upstream waits tolerate
 * transient throws.
 */
export function withResilientReads(node: AztecNode): AztecNode {
  return new Proxy(node, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== 'function') {
        return value;
      }
      const method = typeof prop === 'string' ? prop : '';
      if (!isIdempotentRead(method)) {
        return value.bind(target);
      }
      const call = value as (...args: unknown[]) => Promise<unknown>;
      return async (...args: unknown[]): Promise<unknown> => {
        let lastErr: unknown;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
          try {
            return await call.apply(target, args);
          } catch (err) {
            if (!isTransient(err)) {
              throw err;
            }
            lastErr = err;
            const delay = Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
            log.warn(
              `node.${method} transient RPC failure (attempt ${attempt}/${MAX_ATTEMPTS}); retrying in ${delay}ms: ${
                (err as Error)?.message ?? String(err)
              }`,
            );
            await sleep(delay);
          }
        }
        throw lastErr;
      };
    },
  }) as AztecNode;
}
