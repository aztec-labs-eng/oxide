import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { describe, expect, it, jest } from '@jest/globals';

import { ManifestSipaGenerations, mergeGenerations, parseManifestGenerations } from './sipa_generations.js';

const [
  factory,
  oldFactory,
  impl,
  oldImpl,
  olderImpl,
  subsidyA,
  subsidyB,
  oldSubsidyA,
  otherChainFactory,
  legacyPortal,
] = Array.from({ length: 10 }, () => EthAddress.random());

/**
 * An environment manifest with one deployment and its history, oldest first:
 * 1. factory `oldFactory`, implementation `olderImpl`, subsidies A = `oldSubsidyA`, B = `subsidyB`;
 * 2. a new implementation in the same factory: `oldImpl`;
 * 3. a new factory, implementation and subsidy A: `factory`, `impl`, `subsidyA`.
 * Each revision holds the values that the next publication replaced. A deployment on another chain and a legacy entry
 * with no SIPA contracts are left out.
 */
function manifest(): { schemaVersion: string; deployments: Record<string, unknown>[] } {
  return {
    schemaVersion: '5',
    deployments: [
      {
        chainId: '11155111',
        sipaFactory: factory.toString(),
        depositSIPAImplementation: impl.toString(),
        bridges: [
          { bridgeId: 'brg-a', depositSubsidy: subsidyA.toString() },
          { bridgeId: 'brg-b', depositSubsidy: subsidyB.toString() },
        ],
        revisions: [
          { updatedAt: 't1', gitSha: 'a', depositSIPAImplementation: olderImpl.toString() },
          {
            updatedAt: 't2',
            gitSha: 'b',
            sipaFactory: oldFactory.toString(),
            depositSIPAImplementation: oldImpl.toString(),
            bridges: [{ bridgeId: 'brg-a', key: 'dai', depositSubsidy: oldSubsidyA.toString() }],
          },
        ],
      },
      { chainId: '1', sipaFactory: otherChainFactory.toString(), depositSIPAImplementation: impl.toString() },
      { chainId: '11155111', bridges: [{ portal: legacyPortal.toString(), depositSubsidy: '' }] },
    ],
  };
}

describe('parseManifestGenerations', () => {
  it('rebuilds each generation from the entry and its revisions, newest first', () => {
    expect(parseManifestGenerations(manifest(), 11155111n)).toEqual([
      { sipaFactory: factory, depositImplementation: impl, depositSubsidies: [subsidyA, subsidyB] },
      { sipaFactory: oldFactory, depositImplementation: oldImpl, depositSubsidies: [oldSubsidyA, subsidyB] },
      { sipaFactory: oldFactory, depositImplementation: olderImpl, depositSubsidies: [oldSubsidyA, subsidyB] },
    ]);
  });

  it('adds no generation for a revision that changes no SIPA contract', () => {
    const value = manifest();
    (value.deployments[0].revisions as unknown[]).push({ updatedAt: 't3', gitSha: 'c', enclaveUrl: 'https://old' });
    expect(parseManifestGenerations(value, 11155111n)).toHaveLength(3);
  });

  it('rejects another schema and a field that is not an address', () => {
    expect(() => parseManifestGenerations({ ...manifest(), schemaVersion: '4' }, 1n)).toThrow('schemaVersion');
    const broken = manifest();
    broken.deployments[0].sipaFactory = 'not an address';
    expect(() => parseManifestGenerations(broken, 11155111n)).toThrow('deployments[0].sipaFactory is not an address');
  });
});

describe('mergeGenerations', () => {
  it('merges the subsidies of the same factory and implementation, and keeps the first position', () => {
    const merged = mergeGenerations(
      [{ sipaFactory: factory, depositImplementation: impl, depositSubsidies: [subsidyA] }],
      [
        { sipaFactory: oldFactory, depositImplementation: oldImpl, depositSubsidies: [] },
        { sipaFactory: factory, depositImplementation: impl, depositSubsidies: [subsidyB, subsidyA] },
      ],
    );
    expect(merged).toEqual([
      { sipaFactory: factory, depositImplementation: impl, depositSubsidies: [subsidyA, subsidyB] },
      { sipaFactory: oldFactory, depositImplementation: oldImpl, depositSubsidies: [] },
    ]);
  });
});

describe('ManifestSipaGenerations', () => {
  const response = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

  it('reuses a recent copy, refreshes on request only after the minimum age, and keeps the last good copy', async () => {
    let now = 0;
    const fetchFn = jest.fn<typeof fetch>().mockImplementation(() => response(manifest()));
    const generations = new ManifestSipaGenerations('https://example.invalid/releases.json', {
      fetchFn,
      now: () => now,
      maxAgeMs: 1000,
      minRefreshMs: 100,
    });
    const expected = parseManifestGenerations(manifest(), 11155111n);

    await expect(generations.get(11155111n)).resolves.toEqual(expected);
    now = 50;
    await generations.get(11155111n, true);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    now = 150;
    await generations.get(11155111n, false);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await generations.get(11155111n, true);
    expect(fetchFn).toHaveBeenCalledTimes(2);

    fetchFn.mockImplementation(() => response({}, 503));
    now = 5000;
    await expect(generations.get(11155111n)).resolves.toEqual(expected);
    expect(fetchFn).toHaveBeenCalledTimes(3);

    // A failed read is not tried again before the minimum refresh age.
    now = 5050;
    await expect(generations.get(11155111n, true)).resolves.toEqual(expected);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    now = 5200;
    await generations.get(11155111n, true);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it('gives up on a stalled read, and does not read again right after the failure', async () => {
    let now = 0;
    const fetchFn = jest
      .fn<typeof fetch>()
      .mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) =>
            init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)),
          ),
      );
    const generations = new ManifestSipaGenerations('https://example.invalid/releases.json', {
      fetchFn,
      now: () => now,
      minRefreshMs: 100,
      timeoutMs: 10,
    });
    await expect(generations.get(1n)).rejects.toThrow('cannot read the SIPA generations');
    now = 50;
    await expect(generations.get(1n, true)).rejects.toThrow('cannot read the SIPA generations');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('fails when it has no good copy', async () => {
    const generations = new ManifestSipaGenerations('https://example.invalid/releases.json', {
      fetchFn: () => response({}, 404),
    });
    await expect(generations.get(1n)).rejects.toThrow('HTTP 404');
  });
});
