import { keccak256 } from 'viem';

import type { L1Code, L1IndexContent } from './index_format.js';

/** What a create's initcode is. */
export type CreationMatch = { kind: 'artifact'; code: L1Code } | { kind: 'clone'; implementation: string };

const EIP1167_PREFIX = '3d602d80600a3d3981f3363d3d373d3d3d363d73';
const CLONE_SUFFIX = '5af43d82803e903d91602b57fd5bf3';
const OZ_ARGS_PREFIX = '3d81600a3d39f3363d3d373d3d3d363d73';
const LINK_PLACEHOLDER = /__\$[0-9a-f]{34}\$__/g;

/**
 * Recognizes the clone templates by structure: the EIP-1167 minimal proxy, and the OpenZeppelin `Clones` layout with
 * immutable arguments (`61 <len> 3d81600a3d39f3 363d3d373d3d3d363d73 <impl> 5af43d82803e903d91602b57fd5bf3 <args>`).
 * Returns the implementation address, or undefined.
 */
export function cloneImplementation(initcode: string): string | undefined {
  const hex = initcode.startsWith('0x') ? initcode.slice(2) : initcode;
  const implAt = (offset: number) => {
    const impl = hex.slice(offset, offset + 40);
    return hex.slice(offset + 40, offset + 40 + CLONE_SUFFIX.length) === CLONE_SUFFIX ? `0x${impl}` : undefined;
  };
  if (hex.length === EIP1167_PREFIX.length + 40 + CLONE_SUFFIX.length && hex.startsWith(EIP1167_PREFIX)) {
    return implAt(EIP1167_PREFIX.length);
  }
  if (hex.startsWith('61') && hex.slice(6, 6 + OZ_ARGS_PREFIX.length) === OZ_ARGS_PREFIX) {
    const runtimeLength = parseInt(hex.slice(2, 6), 16);
    const headerLength = 6 + OZ_ARGS_PREFIX.length + 40 + CLONE_SUFFIX.length;
    const argsLength = (hex.length - headerLength) / 2;
    if (runtimeLength === argsLength + 0x2d) {
      return implAt(6 + OZ_ARGS_PREFIX.length);
    }
  }
  return undefined;
}

/**
 * The end of the last solc metadata in `hex` (`64736f6c6343 <version> 0033`, the `solc` field that ends the CBOR), as
 * a hex offset, or undefined when there is none. Constructor arguments follow it in an initcode.
 */
function metadataEnd(hex: string): number | undefined {
  for (let at = hex.lastIndexOf('64736f6c6343'); at >= 0; at = hex.lastIndexOf('64736f6c6343', at - 1)) {
    if (at % 2 === 0 && hex.slice(at + 18, at + 22) === '0033') {
      return at + 22;
    }
  }
  return undefined;
}

/**
 * keccak256 of an initcode without its constructor arguments: the bytes up to the end of the last solc metadata. The
 * whole initcode when there is none. It names the same external contract for any constructor arguments.
 */
export function creationCodeHash(initcode: string): string {
  const hex = initcode.startsWith('0x') ? initcode.slice(2) : initcode;
  return keccak256(`0x${hex.slice(0, metadataEnd(hex) ?? hex.length)}`);
}

/**
 * The last solc metadata of an initcode or a creation object, with its 2-byte length, as lowercase hex with a `0x`
 * prefix. Link placeholders and constructor arguments do not change it. Undefined when there is none.
 */
export function creationMetadata(initcode: string): string | undefined {
  const hex = (initcode.startsWith('0x') ? initcode.slice(2) : initcode).toLowerCase();
  const end = metadataEnd(hex);
  return end === undefined ? undefined : `0x${hex.slice(end - 2 * (0x33 + 2), end)}`;
}

/** A creation object split around its link placeholders, for prefix matching with the placeholders masked. */
interface CreationPattern {
  code: L1Code;
  length: number;
  segments: [number, string][];
}

/** Finds the artifact of a runtime metadata tail or of an initcode. */
export class CodeLookup {
  private readonly byTail = new Map<string, L1Code>();
  private readonly byHead = new Map<string, CreationPattern[]>();
  private readonly pcMaps = new Map<string, Map<number, number>>();
  private readonly externalTails: Set<string>;

  constructor(readonly index: L1IndexContent) {
    this.externalTails = new Set(index.externalTails);
    for (const code of index.codes) {
      if (code.runtimeTail) {
        this.byTail.set(code.runtimeTail, code);
      }
      if (code.creation) {
        const hex = code.creation.slice(2);
        const segments: [number, string][] = [];
        let last = 0;
        for (const match of hex.matchAll(LINK_PLACEHOLDER)) {
          segments.push([last, hex.slice(last, match.index)]);
          last = match.index + match[0].length;
        }
        segments.push([last, hex.slice(last)]);
        const pattern = { code, length: hex.length, segments };
        const head = hex.slice(0, 64);
        this.byHead.set(head, [...(this.byHead.get(head) ?? []), pattern]);
      }
    }
    for (const patterns of this.byHead.values()) {
      patterns.sort((a, b) => b.length - a.length);
    }
  }

  /** The runtime metadata of every production artifact, for the tracer's `known` list. */
  contributorTails(): Record<string, 1> {
    const known: Record<string, 1> = {};
    for (const code of this.index.codes) {
      if (code.contributor && code.runtimeTail) {
        known[code.runtimeTail] = 1;
      }
    }
    return known;
  }

  byRuntimeTail(tail: string): L1Code | undefined {
    return this.byTail.get(tail);
  }

  /** The artifact whose creation object starts `initcode` (constructor arguments follow it), or a clone template. */
  matchCreation(initcode: string): CreationMatch | undefined {
    const hex = initcode.startsWith('0x') ? initcode.slice(2) : initcode;
    for (const pattern of this.byHead.get(hex.slice(0, 64)) ?? []) {
      if (hex.length >= pattern.length && pattern.segments.every(([at, part]) => hex.startsWith(part, at))) {
        return { kind: 'artifact', code: pattern.code };
      }
    }
    const implementation = cloneImplementation(hex);
    return implementation ? { kind: 'clone', implementation } : undefined;
  }

  /** True when `initcode` is code from an external project, which the suites deploy on purpose. */
  isExternal(initcode: string): boolean {
    const metadata = creationMetadata(initcode);
    return metadata !== undefined && this.externalTails.has(metadata);
  }

  /** The pc-to-anchor map of the runtime or creation code of a production artifact. */
  pcMap(code: L1Code, part: 'runtime' | 'creation'): Map<number, number> {
    const key = `${part}:${code.artifact}`;
    let map = this.pcMaps.get(key);
    if (!map) {
      const pairs = (part === 'runtime' ? code.runtimePcs : code.creationPcs) ?? [];
      map = new Map();
      for (let i = 0; i < pairs.length; i += 2) {
        map.set(pairs[i], pairs[i + 1]);
      }
      this.pcMaps.set(key, map);
    }
    return map;
  }
}
