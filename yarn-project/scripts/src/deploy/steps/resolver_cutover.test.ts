import { describe, expect, it } from '@jest/globals';

import { resolverRecordUpdate } from './resolver_cutover.js';

const RECORD = {
  publicKey: { x: 1n, y: 2n },
  bn254KeyG1: { x: 3n, y: 4n },
  bn254KeyG2: { xIm: 5n, xRe: 6n, yIm: 7n, yRe: 8n },
  l2Address: '0x00000000000000000000000000000000000000000000000000000000000000AA' as `0x${string}`,
  url: 'https://gateway.example/{sender}/{data}',
  oxidePortal: '0x00000000000000000000000000000000000000A1' as `0x${string}`,
};

describe('resolverRecordUpdate', () => {
  it('changes nothing when the record already names the target, whatever the address case', () => {
    const update = resolverRecordUpdate(RECORD, {
      oxidePortal: RECORD.oxidePortal.toLowerCase() as `0x${string}`,
      l2Address: RECORD.l2Address.toLowerCase() as `0x${string}`,
      url: RECORD.url,
    });
    expect(update.changed).toEqual([]);
  });

  it('names each field that differs and applies all of them to one record', () => {
    const target = {
      oxidePortal: '0x00000000000000000000000000000000000000B2' as `0x${string}`,
      l2Address: RECORD.l2Address,
      url: 'https://gateway2.example/{sender}/{data}',
    };
    const update = resolverRecordUpdate(RECORD, target);
    expect(update.changed.map(c => c.field)).toEqual(['oxidePortal', 'url']);
    expect(update.next).toEqual({ ...RECORD, ...target });
    expect(update.next.publicKey).toBe(RECORD.publicKey);
  });
});
