/**
 * Vendored from `@aztec-labs/aztec-node@5.2.0` (`src/modules/block_parameter.ts`). The node keeps this helper outside its
 * exports map, and depending on `@aztec-labs/aztec-node` would pull a p2p stack and a prover into a package that only
 * reads a database. Only the block variant is kept; checkpoint parameters are resolved by the archiver stores.
 */
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { BadRequestError } from '@aztec-labs/foundation/json-rpc';
import { BlockHash, type BlockParameter, BlockTag, type NormalizedBlockParameter } from '@aztec-labs/stdlib/block';

/** True when `value` is a {@link BlockTag}. */
export function isBlockTag(value: string): value is BlockTag {
  return BlockTag.includes(value as BlockTag);
}

/**
 * Normalizes a {@link BlockParameter} (which may be a bare value) into its object form. Performs no chain-tip
 * resolution: tag lookups are left to the underlying block source.
 */
export function normalizeBlockParameter(param: BlockParameter): NormalizedBlockParameter {
  if (BlockHash.isBlockHash(param)) {
    return { hash: param };
  }
  if (typeof param === 'number') {
    return { number: param as BlockNumber };
  }
  if (typeof param === 'string') {
    if (isBlockTag(param)) {
      return { tag: param === 'latest' ? 'proposed' : param };
    }
    throw new BadRequestError(`Invalid BlockParameter tag: ${param}`);
  }
  if (typeof param === 'object' && param !== null) {
    if ('number' in param) {
      return { number: param.number };
    }
    if ('hash' in param) {
      return { hash: param.hash };
    }
    if ('archive' in param) {
      return { archive: param.archive };
    }
    if ('tag' in param) {
      if (isBlockTag(param.tag)) {
        return { tag: param.tag };
      }
      throw new BadRequestError(`Invalid BlockParameter tag: ${param.tag}`);
    }
  }
  throw new BadRequestError(`Invalid BlockParameter: ${JSON.stringify(param)}`);
}
