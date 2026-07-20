import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { BlockRef, CursorStore } from './reorg_cursor.js';
import type { TransferEvent, TransferEventStore } from './transfer_event_store.js';
import { TransferIngester } from './transfer_ingester.js';

const TOKEN_A = EthAddress.fromString('0x000000000000000000000000000000000000aaaa');
const TOKEN_B = EthAddress.fromString('0x000000000000000000000000000000000000bbbb');
const RECIPIENT = EthAddress.fromString('0x0000000000000000000000000000000000000001');

const defaultHash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;

function inMemoryCursorStore(initial?: BlockRef): CursorStore {
  let ref = initial;
  return {
    get: () => Promise.resolve(ref),
    set: r => {
      ref = r;
      return Promise.resolve();
    },
  };
}

function fakeTransferEventStore() {
  const inserted: TransferEvent[] = [];
  const deletedFromBlocks: bigint[] = [];
  const store: TransferEventStore = {
    insert: events => {
      inserted.push(...events);
      return Promise.resolve();
    },
    findRecipients: () => Promise.resolve([]),
    deleteFromBlock: block => {
      deletedFromBlocks.push(block);
      return Promise.resolve();
    },
    pruneObservedBefore: () => Promise.resolve(0),
    close: () => Promise.resolve(),
  };
  return { store, inserted, deletedFromBlocks };
}

/** A transfer log keyed by the block it lands in; `getContractEvents` returns those within the queried range. */
function transferLog(to: Address, block: bigint, logIndex = 0) {
  return {
    transactionHash: `0x${block.toString(16).padStart(64, '0')}` as Hex,
    blockNumber: block,
    logIndex,
    args: { to, value: 1n },
  };
}

function fakeClient(opts: {
  hashAt?: (n: bigint) => Hex;
  logsByToken: Record<string, ReturnType<typeof transferLog>[]>;
  onScan?: (params: { address: Address; fromBlock: bigint; toBlock: bigint }) => void;
}): PublicClient {
  const hashAt = opts.hashAt ?? defaultHash;
  return {
    getBlock: ({ blockNumber }: { blockNumber: bigint }) =>
      Promise.resolve({ number: blockNumber, hash: hashAt(blockNumber) }),
    getContractEvents: ({ address, fromBlock, toBlock }: { address: Address; fromBlock: bigint; toBlock: bigint }) => {
      opts.onScan?.({ address, fromBlock, toBlock });
      const logs = opts.logsByToken[address] ?? [];
      return Promise.resolve(logs.filter(l => l.blockNumber >= fromBlock && l.blockNumber <= toBlock));
    },
  } as unknown as PublicClient;
}

describe('TransferIngester', () => {
  it('ingests transfers for every configured token and advances the cursor', async () => {
    const { store, inserted } = fakeTransferEventStore();
    const cursorStore = inMemoryCursorStore({ block: 10n, hash: defaultHash(10n) });
    const client = fakeClient({
      logsByToken: {
        [TOKEN_A.toString()]: [transferLog(RECIPIENT.toString(), 11n)],
        [TOKEN_B.toString()]: [transferLog(RECIPIENT.toString(), 12n)],
      },
    });
    const ingester = new TransferIngester({
      publicClient: client,
      store,
      cursorStore,
      tokens: [TOKEN_A, TOKEN_B],
      window: 1000n,
    });

    await ingester.ingestUpTo(12n, defaultHash(12n));

    expect(inserted).toHaveLength(2);
    expect(inserted.map(e => e.token)).toEqual(expect.arrayContaining([TOKEN_A, TOKEN_B]));
    await expect(cursorStore.get()).resolves.toEqual({ block: 12n, hash: defaultHash(12n) });
  });

  it('scans in window-sized chunks per token', async () => {
    const { store } = fakeTransferEventStore();
    const cursorStore = inMemoryCursorStore({ block: 0n, hash: defaultHash(0n) });
    const scans: Array<{ address: Address; fromBlock: bigint; toBlock: bigint }> = [];
    const client = fakeClient({ logsByToken: {}, onScan: params => scans.push(params) });
    const ingester = new TransferIngester({
      publicClient: client,
      store,
      cursorStore,
      tokens: [TOKEN_A],
      window: 5n,
    });

    await ingester.ingestUpTo(12n, defaultHash(12n));

    expect(scans).toEqual([
      { address: TOKEN_A.toString(), fromBlock: 1n, toBlock: 5n },
      { address: TOKEN_A.toString(), fromBlock: 6n, toBlock: 10n },
      { address: TOKEN_A.toString(), fromBlock: 11n, toBlock: 12n },
    ]);
  });

  it('starts a fresh cursor near the tip and advances without scanning nothing twice', async () => {
    const { store, inserted } = fakeTransferEventStore();
    const cursorStore = inMemoryCursorStore();
    const client = fakeClient({ logsByToken: { [TOKEN_A.toString()]: [transferLog(RECIPIENT.toString(), 990n)] } });
    const ingester = new TransferIngester({
      publicClient: client,
      store,
      cursorStore,
      tokens: [TOKEN_A],
      window: 1000n,
    });

    await ingester.ingestUpTo(1000n, defaultHash(1000n));

    expect(inserted).toHaveLength(1);
    await expect(cursorStore.get()).resolves.toEqual({ block: 1000n, hash: defaultHash(1000n) });
  });

  it('does nothing but advance the cursor when the tip has not moved', async () => {
    const { store, inserted } = fakeTransferEventStore();
    const cursorStore = inMemoryCursorStore({ block: 10n, hash: defaultHash(10n) });
    let scanCalls = 0;
    const client = fakeClient({ logsByToken: {}, onScan: () => scanCalls++ });
    const ingester = new TransferIngester({
      publicClient: client,
      store,
      cursorStore,
      tokens: [TOKEN_A],
      window: 1000n,
    });

    await ingester.ingestUpTo(10n, defaultHash(10n));

    expect(scanCalls).toBe(0);
    expect(inserted).toHaveLength(0);
  });

  it('purges rows from the rewound block before rescanning on a reorg', async () => {
    const { store, deletedFromBlocks } = fakeTransferEventStore();
    // The cursor believes block 160 has `defaultHash(160)`, but the chain's actual hash at 160 differs — i.e. the
    // block the cursor last scanned was reorged out.
    const cursorStore = inMemoryCursorStore({ block: 160n, hash: defaultHash(160n) });
    const forkHeight = 155n;
    const hashAt = (n: bigint): Hex =>
      n >= forkHeight ? (`0xff${n.toString(16).padStart(62, '0')}` as Hex) : defaultHash(n);
    const client = fakeClient({ hashAt, logsByToken: {} });
    const ingester = new TransferIngester({
      publicClient: client,
      store,
      cursorStore,
      tokens: [TOKEN_A],
      window: 1000n,
    });

    await ingester.ingestUpTo(161n, hashAt(161n));

    expect(deletedFromBlocks).toEqual([160n - 64n + 1n]);
  });
});
