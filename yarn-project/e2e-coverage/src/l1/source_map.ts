/** One decoded solc source map entry: the source range of one instruction. */
export interface SourceMapEntry {
  /** Byte offset of the range in the source file. */
  start: number;
  /** Byte length of the range. */
  length: number;
  /** Source id from the build info, or -1 when the instruction has no source. */
  file: number;
}

/**
 * Decodes a compressed solc source map (`s:l:f:j:m;...`). An empty field repeats the value of the previous entry.
 * See https://docs.soliditylang.org/en/latest/internals/source_mappings.html.
 */
export function decodeSourceMap(map: string): SourceMapEntry[] {
  const entries: SourceMapEntry[] = [];
  if (map === '') {
    return entries;
  }
  let start = 0;
  let length = 0;
  let file = -1;
  for (const item of map.split(';')) {
    const [s, l, f] = item.split(':');
    if (s !== undefined && s !== '') {
      start = Number(s);
    }
    if (l !== undefined && l !== '') {
      length = Number(l);
    }
    if (f !== undefined && f !== '') {
      file = Number(f);
    }
    entries.push({ start, length, file });
  }
  return entries;
}

/**
 * Converts a forge bytecode object to bytes. Link reference placeholders (`__$<hash>$__`, 40 characters) become zero
 * bytes, because they are the immediates of PUSH20 instructions and do not change the instruction layout.
 */
export function bytecodeToBytes(object: string): Uint8Array {
  const hex = object.startsWith('0x') ? object.slice(2) : object;
  return Buffer.from(hex.replace(/__\$[0-9a-fA-F]{34}\$__/g, '0'.repeat(40)), 'hex');
}

/**
 * The byte length of the CBOR metadata that solc appends to the code, including its 2-byte length suffix, or
 * undefined when the code has no valid suffix.
 */
export function metadataLength(code: Uint8Array): number | undefined {
  if (code.length < 2) {
    return undefined;
  }
  const length = code[code.length - 2] * 256 + code[code.length - 1] + 2;
  return length <= code.length ? length : undefined;
}

/** The metadata of `code` as lowercase hex with a `0x` prefix, the same string the tracer reports. */
export function metadataTail(code: Uint8Array): string | undefined {
  const length = metadataLength(code);
  if (length === undefined) {
    return undefined;
  }
  return `0x${Buffer.from(code.subarray(code.length - length)).toString('hex')}`;
}

/**
 * The dispatcher entry point of each selector in `selectors` (hex without `0x`): the jump target of the
 * `PUSH4 <selector> ... EQ PUSHn <target> JUMPI` sequence that solc emits for each external function.
 */
export function dispatcherEntries(code: Uint8Array, end: number, selectors: ReadonlySet<string>): Map<string, number> {
  const entries = new Map<string, number>();
  const offsets = instructionOffsets(code, end);
  for (let i = 0; i < offsets.length; i++) {
    const pc = offsets[i];
    if (code[pc] !== 0x63) {
      continue;
    }
    const selector = Buffer.from(code.subarray(pc + 1, pc + 5)).toString('hex');
    if (!selectors.has(selector)) {
      continue;
    }
    for (let j = i + 1; j < Math.min(i + 5, offsets.length - 2); j++) {
      if (code[offsets[j]] !== 0x14) {
        continue;
      }
      const push = code[offsets[j + 1]];
      if (push >= 0x60 && push <= 0x62 && code[offsets[j + 2]] === 0x57) {
        const target = code.subarray(offsets[j + 1] + 1, offsets[j + 1] + 1 + push - 0x5f);
        entries.set(selector, parseInt(Buffer.from(target).toString('hex'), 16));
      }
      break;
    }
  }
  return entries;
}

/**
 * The program counter of each instruction of `code`, in order, up to byte `end`. PUSH1 to PUSH32 skip their
 * immediates. PUSH0 has none.
 */
export function instructionOffsets(code: Uint8Array, end = code.length): number[] {
  const offsets: number[] = [];
  const stop = Math.min(end, code.length);
  let pc = 0;
  while (pc < stop) {
    offsets.push(pc);
    const op = code[pc];
    pc += op >= 0x60 && op <= 0x7f ? op - 0x5e : 1;
  }
  return offsets;
}
