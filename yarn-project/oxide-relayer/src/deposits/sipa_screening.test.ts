import { EthAddress } from '@aztec/aztec.js/addresses';

import { type SanctionsList, UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

import { describe, expect, it, jest } from '@jest/globals';
import type { Address } from 'viem';

import type { KnownSIPA, StateStore } from '../state/types.js';
import { createSipaScreener } from './sipa_screening.js';

const TOKEN = EthAddress.random();
const SIPA = EthAddress.random();
const RECOVERY = EthAddress.random();
const FUNDER = EthAddress.random();
const LISTED = EthAddress.random();

const ANCHOR = 1_000_000n;
const LOOKBACK = 50_400n;
const TIP = ANCHOR + 500n;
const ADDRESSES = { sipa: SIPA, recoveryAddress: RECOVERY };

type ScannedRange = { fromBlock: bigint; toBlock: bigint };

function fakeClient(funders: { from: EthAddress; block: bigint }[] = [], tip: bigint = TIP) {
  const ranges: ScannedRange[] = [];
  const getLogs = jest.fn(({ fromBlock, toBlock }: ScannedRange) => {
    ranges.push({ fromBlock, toBlock });
    return Promise.resolve(
      funders
        .filter(f => f.block >= fromBlock && f.block <= toBlock)
        .map(f => ({ args: { from: f.from.toString() as Address, value: 1n } })),
    );
  });
  const getBlockNumber = jest.fn(() => Promise.resolve(tip));
  return { client: { getLogs, getBlockNumber } as any, ranges };
}

type ScreeningStore = Pick<
  StateStore,
  'getKnownSIPA' | 'markSIPAScreenedThrough' | 'recordSIPAFunders' | 'listSIPAFunders'
>;

/** Mirrors the store: the cursor never moves backwards, and the funder set is a set. */
function fakeStore(known: Partial<KnownSIPA> | undefined): ScreeningStore & { marks: bigint[]; calls: string[] } {
  const row = known === undefined ? undefined : ({ ...known } as KnownSIPA);
  const marks: bigint[] = [];
  const calls: string[] = [];
  const funders = new Map<string, EthAddress>();
  return {
    marks,
    calls,
    getKnownSIPA: () => Promise.resolve(row === undefined ? undefined : ({ ...row } as KnownSIPA)),
    markSIPAScreenedThrough: (_sipa, block) => {
      calls.push('mark');
      marks.push(block);
      if (row !== undefined && (row.screenedThroughL1Block === undefined || row.screenedThroughL1Block < block)) {
        row.screenedThroughL1Block = block;
      }
      return Promise.resolve();
    },
    recordSIPAFunders: (_sipa, found) => {
      calls.push('record');
      for (const funder of found) {
        funders.set(funder.toString().toLowerCase(), funder);
      }
      return Promise.resolve();
    },
    listSIPAFunders: () => Promise.resolve([...funders.values()]),
  };
}

const sdnList: SanctionsList = { isListed: address => address.equals(LISTED) };

function screener(
  opts: {
    client?: any;
    store?: ScreeningStore;
    sanctionsList?: SanctionsList;
    lookbackBlocks?: bigint;
  } = {},
) {
  return createSipaScreener({
    sanctionsList: opts.sanctionsList ?? sdnList,
    publicClient: opts.client ?? fakeClient([{ from: FUNDER, block: ANCHOR - 1n }]).client,
    store: opts.store ?? fakeStore({ broadcastL1Block: ANCHOR }),
    tokens: [TOKEN],
    lookbackBlocks: opts.lookbackBlocks ?? LOOKBACK,
    logScanWindow: 10_000n,
  });
}

describe('createSipaScreener', () => {
  it('starts a first screen below the broadcast block, however long the sweep has been deferred', async () => {
    // The start is pinned to the anchor, not to the tip, so funding cannot age out of the window while a sweep
    // waits. A sweep cannot outlast the screen.
    const { client, ranges } = fakeClient([{ from: LISTED, block: ANCHOR - 100n }], ANCHOR + 900_000n);

    await expect(screener({ client }).isSanctioned(ADDRESSES)).resolves.toBe(true);

    expect(ranges[0].fromBlock).toBe(ANCHOR - LOOKBACK);
  });

  it('resumes a re-screen from the blocks it has not read, not from the whole history', async () => {
    const { client, ranges } = fakeClient([{ from: FUNDER, block: ANCHOR - 100n }]);
    const store = fakeStore({ broadcastL1Block: ANCHOR });
    const sipaScreener = screener({ client, store });

    await expect(sipaScreener.isSanctioned(ADDRESSES)).resolves.toBe(false);
    expect(ranges.splice(0)[0].fromBlock).toBe(ANCHOR - LOOKBACK);

    await expect(sipaScreener.isSanctioned(ADDRESSES)).resolves.toBe(false);

    expect(store.marks[0]).toBe(TIP - 64n);
    expect(ranges[0].fromBlock).toBe(TIP - 63n);
  });

  it('records the funders it read before it moves the cursor past them', async () => {
    // Reversing these loses a funder to any crash in between: the cursor would say the range was read.
    const { client } = fakeClient([{ from: FUNDER, block: ANCHOR - 100n }]);
    const store = fakeStore({ broadcastL1Block: ANCHOR });

    await expect(screener({ client, store }).isSanctioned(ADDRESSES)).resolves.toBe(false);

    expect(store.calls).toEqual(['record', 'mark']);
  });

  it('re-checks a funder read earlier against the sanctions list as it stands now', async () => {
    // The list is refreshed daily. A funder that was clean when its transfer was read must still be caught once
    // OFAC lists it, even though its block is below the scan cursor and is never read again.
    const { client } = fakeClient([{ from: FUNDER, block: ANCHOR - 100n }]);
    const store = fakeStore({ broadcastL1Block: ANCHOR });
    const listed = new Set<string>();
    const refreshableList: SanctionsList = { isListed: address => listed.has(address.toString()) };

    await expect(screener({ client, store, sanctionsList: refreshableList }).isSanctioned(ADDRESSES)).resolves.toBe(
      false,
    );

    listed.add(FUNDER.toString());

    await expect(screener({ client, store, sanctionsList: refreshableList }).isSanctioned(ADDRESSES)).resolves.toBe(
      true,
    );
  });

  it('advances the cursor even when it reads no funder, so a stuck SIPA does not re-read its whole history', async () => {
    const { client, ranges } = fakeClient();
    const store = fakeStore({ broadcastL1Block: ANCHOR });
    const sipaScreener = screener({ client, store });

    await expect(sipaScreener.isSanctioned(ADDRESSES)).rejects.toThrow(UnscreenableSipaError);
    const firstAttempt = ranges.splice(0);
    await expect(sipaScreener.isSanctioned(ADDRESSES)).rejects.toThrow(UnscreenableSipaError);

    expect(firstAttempt[0].fromBlock).toBe(ANCHOR - LOOKBACK);
    expect(ranges[0].fromBlock).toBe(TIP - 63n);
  });

  it('keeps blocking on a listed funder across re-screens, without re-reading its block', async () => {
    const { client } = fakeClient([{ from: LISTED, block: ANCHOR - 1n }]);
    const store = fakeStore({ broadcastL1Block: ANCHOR });

    await expect(screener({ client, store }).isSanctioned(ADDRESSES)).resolves.toBe(true);
    await expect(screener({ client, store }).isSanctioned(ADDRESSES)).resolves.toBe(true);
  });

  it('passes a re-screen that finds no new transfer, once a funder has been read', async () => {
    const { client } = fakeClient([{ from: FUNDER, block: ANCHOR - 1n }]);
    const store = fakeStore({ broadcastL1Block: ANCHOR });

    await expect(screener({ client, store }).isSanctioned(ADDRESSES)).resolves.toBe(false);
    const quiet = fakeClient([], TIP + 1_000n);
    await expect(screener({ client: quiet.client, store }).isSanctioned(ADDRESSES)).resolves.toBe(false);
  });

  it('follows the chain tip, so a deposit made after discovery is still attributed to its sender', async () => {
    const afterDiscovery = ANCHOR + 400n;
    const { client, ranges } = fakeClient([{ from: LISTED, block: afterDiscovery }]);

    await expect(screener({ client }).isSanctioned(ADDRESSES)).resolves.toBe(true);
    expect(ranges[ranges.length - 1].toBlock).toBe(TIP);
  });

  it('finds a funder at the oldest edge of the window', async () => {
    const { client, ranges } = fakeClient([{ from: FUNDER, block: ANCHOR - LOOKBACK }]);

    await expect(screener({ client }).isSanctioned(ADDRESSES)).resolves.toBe(false);
    expect(ranges[0].fromBlock).toBe(ANCHOR - LOOKBACK);
  });

  it('refuses to sweep a SIPA whose funding is older than the window', async () => {
    // The funding transfer predates the anchored start, so no gate ever saw its sender. Passing here would sweep
    // an unscreened funder; the screen refuses and the sweep defers instead.
    const { client } = fakeClient([{ from: LISTED, block: ANCHOR - LOOKBACK - 1n }]);

    await expect(screener({ client }).isSanctioned(ADDRESSES)).rejects.toThrow(UnscreenableSipaError);
  });

  it('keeps screening a SIPA whose tip has run far above its broadcast block', async () => {
    // A late top-up, or a long deferral, must not make a SIPA permanently unsweepable: the scan widens.
    const { client } = fakeClient([{ from: FUNDER, block: ANCHOR + 200n }], ANCHOR + 100_000n);

    await expect(screener({ client, lookbackBlocks: 100n }).isSanctioned(ADDRESSES)).resolves.toBe(false);
  });

  it('clamps the scan at the genesis block for a SIPA discovered inside the lookback', async () => {
    const { client, ranges } = fakeClient([{ from: FUNDER, block: 5n }], 10n);

    await expect(
      screener({ client, store: fakeStore({ broadcastL1Block: 10n }) }).isSanctioned(ADDRESSES),
    ).resolves.toBe(false);

    expect(ranges).toEqual([{ fromBlock: 0n, toBlock: 10n }]);
  });

  it('refuses to screen a SIPA with no recorded broadcast block', async () => {
    const { client, ranges } = fakeClient();

    await expect(screener({ client, store: fakeStore({}) }).isSanctioned(ADDRESSES)).rejects.toThrow(
      UnscreenableSipaError,
    );
    await expect(screener({ client, store: fakeStore(undefined) }).isSanctioned(ADDRESSES)).rejects.toThrow(
      UnscreenableSipaError,
    );
    // The shape a store written before the broadcast anchor takes after the upgrade: a screen cursor and no anchor.
    // The cursor must not stand in for the anchor, or the screen reads a range that starts after the funding.
    await expect(
      screener({ client, store: fakeStore({ screenedThroughL1Block: ANCHOR }) }).isSanctioned(ADDRESSES),
    ).rejects.toThrow(UnscreenableSipaError);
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
