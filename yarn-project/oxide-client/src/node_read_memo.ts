import type { AztecNode } from '@aztec/aztec.js/node';

const MEMOIZED_READS: ReadonlySet<string> = new Set([
  'getTxEffect',
  'getBlock',
  'getBlocks',
  'getBlockHeader',
  'getBlockHashMembershipWitness',
  'getPublicDataWitness',
  'getBlockByArchive',
]);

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
        const key = `${String(prop)}:${args.map(a => String(a)).join('|')}`;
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
