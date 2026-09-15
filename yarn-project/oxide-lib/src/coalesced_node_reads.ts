import type { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { type BlockParameter, inspectBlockParameter } from '@aztec/stdlib/block';
import type {
  AztecNode,
  BlockIncludeOptions,
  BlockResponse,
  BlocksIncludeOptions,
  CheckpointIncludeOptions,
  CheckpointResponse,
} from '@aztec/stdlib/interfaces/client';

type CoalescedMethods = Pick<AztecNode, 'getChainTips' | 'getBlock' | 'getBlockData' | 'getBlocks' | 'getCheckpoints'>;

function optionsKey(options: object | undefined): string {
  return Object.entries(options ?? {})
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(',');
}

export function coalesceNodeReads(node: AztecNode): AztecNode {
  const inFlight = new Map<string, Promise<unknown>>();

  const share = <T>(key: string, fetch: () => Promise<T>): Promise<T> => {
    const existing = inFlight.get(key) as Promise<T> | undefined;
    if (existing) {
      return existing;
    }
    const promise = fetch();
    inFlight.set(key, promise);
    promise.then(
      () => inFlight.delete(key),
      () => inFlight.delete(key),
    );
    return promise;
  };

  const overrides: CoalescedMethods = {
    getChainTips: () => share('getChainTips', () => node.getChainTips()),
    getBlock: <Opts extends BlockIncludeOptions>(param: BlockParameter, options?: Opts) =>
      share(`getBlock:${inspectBlockParameter(param)}:${optionsKey(options)}`, () =>
        node.getBlock(param, options),
      ) as Promise<BlockResponse<Opts> | undefined>,
    getBlockData: param => share(`getBlockData:${inspectBlockParameter(param)}`, () => node.getBlockData(param)),
    getBlocks: <Opts extends BlocksIncludeOptions>(from: BlockNumber, limit: number, options?: Opts) =>
      share(`getBlocks:${from}:${limit}:${optionsKey(options)}`, () => node.getBlocks(from, limit, options)) as Promise<
        BlockResponse<Opts>[]
      >,
    getCheckpoints: <Opts extends CheckpointIncludeOptions>(from: CheckpointNumber, limit: number, options?: Opts) =>
      share(`getCheckpoints:${from}:${limit}:${optionsKey(options)}`, () =>
        node.getCheckpoints(from, limit, options),
      ) as Promise<CheckpointResponse<Opts>[]>,
  };

  return new Proxy(node, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[property as keyof CoalescedMethods];
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
