/**
 * Vendored from `@aztec-labs/aztec-node@6.0.0-nightly.20260929` (`src/modules/block_parameter.ts`, and the anchor
 * handling of `src/modules/unseen_block_hold_off.ts`). The node keeps these helpers outside its exports map, and
 * depending on `@aztec-labs/aztec-node` would pull a p2p stack and a prover into a package that only reads a database.
 * Only the block variant is kept; checkpoint parameters are resolved by the archiver stores. A snapshot never sees a
 * new block, so an anchor miss is not held off.
 */
import type { BlockNumber } from '@aztec-labs/foundation/branded-types';
import { BadRequestError } from '@aztec-labs/foundation/json-rpc';
import {
  type AnchoredBlockParameter,
  type BlockData,
  BlockHash,
  type BlockParameter,
  BlockTag,
  type L2Block,
  type NormalizedBlockParameter,
  isAnchoredBlockParameter,
} from '@aztec-labs/stdlib/block';

/** True when `value` is a {@link BlockTag}. */
export function isBlockTag(value: string): value is BlockTag {
  return BlockTag.includes(value as BlockTag);
}

/**
 * Normalizes a {@link BlockParameter} (which may be a bare value) into a {@link NormalizedBlockParameter} object
 * form, or into an {@link AnchoredBlockParameter} when it names a block by both number and hash. Performs no
 * chain-tip resolution — tag lookups are deferred to the underlying block source.
 *
 * The anchored form must not go to the block source: read it with {@link readBlockAt}.
 */
export function normalizeBlockParameter(param: BlockParameter): NormalizedBlockParameter | AnchoredBlockParameter {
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
    // Read the selectors by value rather than by key presence: an in-process caller can hand over an object built
    // from optional fields, where a selector it did not mean to set is present but undefined.
    const number = 'number' in param ? param.number : undefined;
    const hash = 'hash' in param ? param.hash : undefined;
    if (number !== undefined && hash !== undefined) {
      return { number, hash };
    }
    if (number !== undefined) {
      return { number };
    }
    if (hash !== undefined) {
      return { hash };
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

/**
 * Reads the block that `query` names through `read`. An anchor is read by its hash alone, and the block is returned
 * only if it is at the anchor's height. The block source resolves `number` before `hash`, so an anchor passed through
 * as it is would be read by height and lose the fork that its hash pins.
 */
export async function readBlockAt<T extends BlockData | L2Block>(
  query: NormalizedBlockParameter | AnchoredBlockParameter,
  read: (query: NormalizedBlockParameter) => Promise<T | undefined>,
): Promise<T | undefined> {
  if (!isAnchoredBlockParameter(query)) {
    return await read(query);
  }
  const value = await read({ hash: query.hash });
  if (value === undefined) {
    return undefined;
  }
  const blockNumber = value.header.getBlockNumber();
  if (blockNumber !== query.number) {
    throw new BadRequestError(
      `Anchor block ${query.hash.toString()} is block ${blockNumber}, not the requested block ${query.number}`,
    );
  }
  return value;
}
