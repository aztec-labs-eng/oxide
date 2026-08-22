import { EthAddress } from '@aztec/aztec.js/addresses';

import type { SanctionsList } from '@oxide/watcher-lib/sanctions';

import { describe, expect, it, jest } from '@jest/globals';
import type { Address } from 'viem';

import type { KnownSIPA, StateStore } from '../state/types.js';
import { UnscreenableSipaError, createSipaScreener } from './sipa_screening.js';

const TOKEN = EthAddress.random();
const SIPA = EthAddress.random();
const RECOVERY = EthAddress.random();
const FUNDER = EthAddress.random();
const LISTED = EthAddress.random();

const ANCHOR = 1_000_000n;
const LOOKBACK = 50_400n;
const ADDRESSES = { sipa: SIPA, recoveryAddress: RECOVERY };

type ScannedRange = { fromBlock: bigint; toBlock: bigint };

function fakeClient(funders: { from: EthAddress; block: bigint }[] = []) {
  const ranges: ScannedRange[] = [];
  const getLogs = jest.fn(({ fromBlock, toBlock }: ScannedRange) => {
    ranges.push({ fromBlock, toBlock });
    return Promise.resolve(
      funders
        .filter(f => f.block >= fromBlock && f.block <= toBlock)
        .map(f => ({ args: { from: f.from.toString() as Address, value: 1n } })),
    );
  });
  return { client: { getLogs } as any, ranges };
}

function fakeStore(known: Partial<KnownSIPA> | undefined): Pick<StateStore, 'getKnownSIPA'> {
  return { getKnownSIPA: () => Promise.resolve(known === undefined ? undefined : ({ ...known } as KnownSIPA)) };
}

const sdnList: SanctionsList = { isListed: address => address.equals(LISTED) };

function screener(
  opts: {
    client?: any;
    store?: Pick<StateStore, 'getKnownSIPA'>;
    sanctionsList?: SanctionsList;
    lookbackBlocks?: bigint;
  } = {},
) {
  return createSipaScreener({
    sanctionsList: opts.sanctionsList ?? sdnList,
    publicClient: opts.client ?? fakeClient().client,
    store: opts.store ?? fakeStore({ discoveryL1Block: ANCHOR }),
    tokens: [TOKEN],
    lookbackBlocks: opts.lookbackBlocks ?? LOOKBACK,
    logScanWindow: 10_000n,
  });
}

describe('createSipaScreener', () => {
  it('scans the same window on every attempt, however long the sweep has been deferred', async () => {
    const { client, ranges } = fakeClient([{ from: LISTED, block: ANCHOR - 100n }]);
    const sipaScreener = screener({ client });

    await expect(sipaScreener.isSanctioned(ADDRESSES)).resolves.toBe(true);
    const firstAttempt = ranges.splice(0);
    await expect(sipaScreener.isSanctioned(ADDRESSES)).resolves.toBe(true);
    const retryAfterALongDeferral = ranges.splice(0);

    expect(firstAttempt[0].fromBlock).toBe(ANCHOR - LOOKBACK);
    expect(firstAttempt[firstAttempt.length - 1].toBlock).toBe(ANCHOR);
    expect(retryAfterALongDeferral).toEqual(firstAttempt);
  });

  it('finds a funder from long before the sweep, without widening the scan', async () => {
    const { client, ranges } = fakeClient([{ from: FUNDER, block: ANCHOR - LOOKBACK }]);

    await expect(screener({ client }).isSanctioned(ADDRESSES)).resolves.toBe(false);
    expect(ranges.every(range => range.toBlock <= ANCHOR)).toBe(true);
  });

  it('never issues a query wider than the lookback', async () => {
    const { client, ranges } = fakeClient();

    await screener({ client, lookbackBlocks: 100n }).isSanctioned(ADDRESSES);

    expect(ranges).toEqual([{ fromBlock: ANCHOR - 100n, toBlock: ANCHOR }]);
  });

  it('clamps the scan at the genesis block for a SIPA discovered inside the lookback', async () => {
    const { client, ranges } = fakeClient();

    await screener({ client, store: fakeStore({ discoveryL1Block: 10n }) }).isSanctioned(ADDRESSES);

    expect(ranges).toEqual([{ fromBlock: 0n, toBlock: 10n }]);
  });

  it('refuses to screen a SIPA with no recorded discovery block', async () => {
    const { client, ranges } = fakeClient();

    await expect(screener({ client, store: fakeStore({}) }).isSanctioned(ADDRESSES)).rejects.toThrow(
      UnscreenableSipaError,
    );
    await expect(screener({ client, store: fakeStore(undefined) }).isSanctioned(ADDRESSES)).rejects.toThrow(
      UnscreenableSipaError,
    );
    expect(ranges).toEqual([]);
  });

  it('blocks on a listed funder and passes a clean one', async () => {
    const listed = fakeClient([{ from: LISTED, block: ANCHOR - 1n }]);
    const clean = fakeClient([{ from: FUNDER, block: ANCHOR - 1n }]);

    await expect(screener({ client: listed.client }).isSanctioned(ADDRESSES)).resolves.toBe(true);
    await expect(screener({ client: clean.client }).isSanctioned(ADDRESSES)).resolves.toBe(false);
  });

  it('blocks a listed sipa or recovery address without reading the chain', async () => {
    const { client, ranges } = fakeClient();

    await expect(screener({ client }).isSanctioned({ sipa: LISTED, recoveryAddress: RECOVERY })).resolves.toBe(true);
    await expect(screener({ client }).isSanctioned({ sipa: SIPA, recoveryAddress: LISTED })).resolves.toBe(true);
    expect(ranges).toEqual([]);
  });
});
