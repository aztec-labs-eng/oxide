import type { AztecNode } from '@aztec/aztec.js/node';

const MEMOIZED_READS: ReadonlySet<string> = new Set([
  'getTxEffect',
  'getBlock',
  'getBlocks',
  'getBlockData',
  'getBlockHashMembershipWitness',
  'getPublicDataWitness',
]);

/**
 * Stable cache key for an argument list. Class instances (Fr, TxHash, BlockHash, ...) key on their
 * own `toString`; plain objects (`BlockParameter` variants, `{ includeTransactions }` options) are
 * recursed with sorted keys — `String(arg)` would collapse them all to `[object Object]`.
 */
function stableKey(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableKey).join(',')}]`;
  }
  if (typeof value.toString === 'function' && value.toString !== Object.prototype.toString) {
    return (value as { toString(): string }).toString();
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${stableKey(v)}`)
    .join(',')}}`;
}

/**
 * Read-memoizing view of a node, scoped to one operation build. The per-spent-note hint fan-out
 * repeats identical anchored reads — notes sharing a creation tx, a block, or the TEE signer — and
 * the memo collapses each to a single node call. Only immutable historical reads are memoized;
 * every other method passes through.
 */
export function memoizeNodeReads(node: AztecNode): AztecNode {
  const cache = new Map<string, Promise<unknown>>();
  return new Proxy(node, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      if (!MEMOIZED_READS.has(String(prop))) {
        return value.bind(target);
      }
      return (...args: unknown[]) => {
        const key = `${String(prop)}:${args.map(stableKey).join('|')}`;
        if (!cache.has(key)) {
          const promise = value.apply(target, args) as Promise<unknown>;
          promise.catch(() => cache.delete(key));
          cache.set(key, promise);
        }
        return cache.get(key);
      };
    },
  }) as AztecNode;
}
