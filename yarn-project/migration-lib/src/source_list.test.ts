import { describe, expect, it } from '@jest/globals';

import { parseSourceList, selectSources } from './source_list.js';

const SOURCE = {
  id: 'oxide-v1-aztec-v5',
  kind: 'inter-rollup',
  oxideCommit: 'a'.repeat(40),
  aztecVersion: '5.2.0',
  protocol: 1,
  portals: ['dai'],
  artifact: { file: 'oxide-source-aaaaaaaaaaaa-linux-x64.tar.zst', sha256: 'b'.repeat(64) },
};

const list = (...sources: unknown[]) => ({
  schemaVersion: 1,
  artifactBaseUrl: 'https://example.com/artifacts/',
  sources,
});

describe('parseSourceList', () => {
  it('accepts a pinned source', () => {
    expect(parseSourceList(list(SOURCE)).sources).toEqual([SOURCE]);
  });

  it.each([
    ['a branch name for the commit', { oxideCommit: 'main' }, /oxideCommit/],
    ['a short commit', { oxideCommit: 'a'.repeat(12) }, /oxideCommit/],
    ['a digest that is not sha256', { artifact: { ...SOURCE.artifact, sha256: 'abc' } }, /sha256/],
    ['an unknown kind', { kind: 'sideways' }, /kind/],
    ['no portal', { portals: [] }, /portals/],
    ['a repeated portal', { portals: ['dai', 'dai'] }, /more than once/],
    ['a protocol that the destination does not speak', { protocol: 9 }, /protocol 9/],
    ['an unknown field', { notes: 'x' }, /notes/],
    ['an artifact that is not a .tar.zst', { artifact: { ...SOURCE.artifact, file: 'x.zip' } }, /tar.zst/],
  ])('rejects %s', (_, change, message) => {
    expect(() => parseSourceList(list({ ...SOURCE, ...change }))).toThrow(message);
  });

  it('accepts a source from the checkout, with no pin', () => {
    const current = { id: 'current-code', kind: 'inter-rollup', fromCheckout: true, portals: ['dai'] };
    expect(parseSourceList(list(SOURCE, current)).sources).toEqual([SOURCE, current]);
  });

  it('rejects a source from the checkout that names a pin', () => {
    const current = {
      id: 'current-code',
      kind: 'inter-rollup',
      fromCheckout: true,
      portals: ['dai'],
      oxideCommit: 'a'.repeat(40),
    };
    expect(() => parseSourceList(list(current))).toThrow(/malformed/);
  });

  it('rejects a repeated source id', () => {
    expect(() => parseSourceList(list(SOURCE, SOURCE))).toThrow(/more than once/);
  });

  it('rejects another schema version', () => {
    expect(() => parseSourceList({ ...list(), schemaVersion: 2 })).toThrow(/schemaVersion/);
  });

  it('rejects an artifact location that is not http, https or file', () => {
    expect(() => parseSourceList({ ...list(), artifactBaseUrl: 'ftp://example.com/' })).toThrow(/artifactBaseUrl/);
  });
});

describe('selectSources', () => {
  const parsed = parseSourceList(list(SOURCE, { ...SOURCE, id: 'other' }));

  it('selects every source without a filter', () => {
    expect(selectSources(parsed, undefined).map(s => s.id)).toEqual(['oxide-v1-aztec-v5', 'other']);
  });

  it('selects the named sources', () => {
    expect(selectSources(parsed, 'other').map(s => s.id)).toEqual(['other']);
  });

  it('fails on an id that the list does not have', () => {
    expect(() => selectSources(parsed, 'typo')).toThrow(/no source typo/);
  });
});
