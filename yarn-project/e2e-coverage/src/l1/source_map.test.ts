import { describe, expect, it } from '@jest/globals';

import { bytecodeToBytes, decodeSourceMap, instructionOffsets, metadataLength, metadataTail } from './source_map.js';

describe('decodeSourceMap', () => {
  it('repeats empty fields from the previous entry', () => {
    expect(decodeSourceMap('10:5:0:-:0;;12:3;:4:-1;;')).toEqual([
      { start: 10, length: 5, file: 0 },
      { start: 10, length: 5, file: 0 },
      { start: 12, length: 3, file: 0 },
      { start: 12, length: 4, file: -1 },
      { start: 12, length: 4, file: -1 },
      { start: 12, length: 4, file: -1 },
    ]);
  });

  it('decodes an empty map to no entries', () => {
    expect(decodeSourceMap('')).toEqual([]);
  });
});

describe('instructionOffsets', () => {
  it('skips PUSH1 to PUSH32 immediates and not PUSH0', () => {
    // PUSH1 0x80, PUSH0, PUSH2 0x0102, PUSH32 <32 bytes>, STOP
    const code = Buffer.from(`6080` + `5f` + `610102` + `7f${'ab'.repeat(32)}` + `00`, 'hex');
    expect(instructionOffsets(code)).toEqual([0, 2, 3, 6, 39]);
  });

  it('stops at the end it is given', () => {
    expect(instructionOffsets(Buffer.from('6001600200', 'hex'), 2)).toEqual([0]);
  });
});

describe('metadata', () => {
  it('reads the CBOR tail from its 2-byte length suffix', () => {
    const code = Buffer.from('6001' + 'a1b2c3' + '0003', 'hex');
    expect(metadataLength(code)).toBe(5);
    expect(metadataTail(code)).toBe('0xa1b2c30003');
  });

  it('rejects a length suffix longer than the code', () => {
    expect(metadataTail(Buffer.from('00ff', 'hex'))).toBeUndefined();
  });
});

describe('bytecodeToBytes', () => {
  it('replaces link placeholders with 20 zero bytes', () => {
    const placeholder = `__$${'a'.repeat(34)}$__`;
    expect(Buffer.from(bytecodeToBytes(`0x73${placeholder}00`)).toString('hex')).toBe(`73${'00'.repeat(20)}00`);
  });
});
