// The light node's L1. An l1-sim chain in this process, loaded from a snapshot of Aztec's L1 contracts as the
// local network deploys them (fixtures/aztec-l1.json, written by `aztec-l1-fixture.ts`), and served on a local port
// in this process (fetchRoutes.ts) for code that dials an L1 URL. The fixture holds two rollups; each light node
// follows one through its own view of the chain (`LightL1.rollup`).
import { InboxContract, OutboxContract, RollupContract } from '@aztec-labs/ethereum/contracts';

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createPublicClient, custom, encodeAbiParameters, hexToBigInt, keccak256 } from 'viem';
import { foundry } from 'viem/chains';

import { route, unroute } from './fetch_routes.js';
import { L1Chain, type L1Snapshot } from './l1_sim/l1_chain.js';
import { createL1Provider } from './l1_sim/provider.js';
import { span } from './spans.js';

/** One Aztec deployment on the L1: its own registry, rollup, Inbox and Outbox. */
export interface RollupFixture {
  addresses: Record<string, `0x${string}`>;
  rollupVersion: number;
}

export interface AztecL1Fixture {
  rollups: RollupFixture[];
  snapshot: L1Snapshot;
}

/** One L1 to L2 message as the archiver's message store keeps it. */
export interface InboxMessage {
  index: bigint;
  leaf: import('@aztec-labs/foundation/curves/bn254').Fr;
  l1BlockNumber: bigint;
  inboxRollingHash: import('@aztec-labs/foundation/curves/bn254').Fr;
}

/** An L1 chain as {@link LightL1.snapshot} records it: the chain and how far the light node has read its Inbox. */
export interface LightL1Snapshot {
  chain: L1Snapshot;
  scanned: string;
}

export interface LightL1 {
  /** The chain now; {@link LightL1.restore} replaces it behind the same URL. */
  readonly chain: L1Chain;
  url: string;
  /** The rollup this view follows. */
  fixture: RollupFixture;
  /**
   * MessageSent events mined since the last committed scan, in Inbox order, and the L1 block the read reached.
   * The scan position moves only through {@link LightL1.inboxScanned}, so a block that fails reads them again.
   */
  newInboxMessages(): Promise<{ messages: InboxMessage[]; through: bigint }>;
  /** Commits a scan through L1 block `through`, once the block that took its messages is sealed. */
  inboxScanned(through: bigint): void;
  /** Whether L1 has mined blocks the light node has not scanned its Inbox in. */
  hasUnscannedBlocks(): boolean;
  /** The Outbox, read the way the archiver reads it. */
  readonly outbox: OutboxContract;
  /**
   * Records a checkpoint on L1 as proposing and proving it would: its archive and the chain tips on the rollup, and
   * its epoch's Outbox root (one checkpoint per epoch). Writes storage directly, as the rollup cheat codes do, and
   * mines a block at the checkpoint's time, as the propose would land.
   */
  settleCheckpoint(checkpoint: bigint, archiveRoot: bigint, outHash: bigint, timestamp: number): Promise<void>;
  /** Moves L1's clock to at least `timestamp` and mines a block there. */
  warpTo(timestamp: number): Promise<void>;
  snapshot(): LightL1Snapshot;
  restore(snapshot: LightL1Snapshot): Promise<void>;
  /** Answers one JSON-RPC request body (single or batch), as the URL's handler does. */
  handle(body: string): Promise<string>;
  /**
   * The same chain, behind the same URL, seen for the fixture's rollup `index`: its own Inbox scan and checkpoints.
   * The first rollup's view is this one. A snapshot records the view's own scan, and a restore sets every view's.
   */
  rollup(index: number): LightL1;
  close(): Promise<void>;
}

let fixtureCache: AztecL1Fixture | undefined;
const loadFixture = (): AztecL1Fixture =>
  (fixtureCache ??= JSON.parse(
    gunzipSync(readFileSync(new URL('../../../../../fixtures/aztec-l1.json.gz', import.meta.url))).toString('utf8'),
  ));

export async function startLightL1(): Promise<LightL1> {
  const { snapshot, rollups } = loadFixture();
  let chain!: L1Chain;
  let provider!: ReturnType<typeof createL1Provider>;
  let client!: ReturnType<typeof createPublicClient>;
  /** What each rollup's view reads: its Inbox and Outbox on the current chain, and how far it has scanned. */
  const views = rollups.map(fixture => ({
    fixture,
    inbox: undefined as unknown as InboxContract,
    outbox: undefined as unknown as OutboxContract,
    scanned: 0n,
  }));
  const use = (next: L1Chain, scannedTo: bigint) => {
    chain = next;
    if (process.env.L1SIM_SLOTS_IN_AN_EPOCH) chain.slotsInAnEpoch = Number(process.env.L1SIM_SLOTS_IN_AN_EPOCH);
    const raw = createL1Provider(chain);
    provider = {
      ...raw,
      request: (args: { method: string; params?: unknown }) =>
        span(`l1.${args.method}`, () => raw.request(args as never)),
    } as typeof raw;
    client = createPublicClient({
      chain: foundry,
      transport: custom(provider),
      pollingInterval: 50,
    });
    for (const view of views) {
      view.inbox = new InboxContract(client as never, view.fixture.addresses.inboxAddress!);
      view.outbox = new OutboxContract(client as never, view.fixture.addresses.outboxAddress!);
      view.scanned = scannedTo;
    }
  };
  // A block with no transactions sends no Inbox message, so one mined right after a scan needs no scan of its own.
  // Only inside `provider.exclusive`, as every direct write here is: a JSON-RPC send (a relayer's) mined between the
  // read and the mine would otherwise be skipped by every view, and its Inbox message lost.
  const mineEmpty = async () => {
    const before = BigInt(chain.head.header.number);
    await chain.mineEmpty();
    for (const view of views) if (view.scanned === before) view.scanned = BigInt(chain.head.header.number);
  };
  const loaded = await L1Chain.load(snapshot);
  use(loaded, BigInt(loaded.head.header.number));
  const answer = async (call: { id?: unknown; method: string; params?: unknown[] }) => {
    try {
      return { jsonrpc: '2.0', id: call.id ?? null, result: await provider.request(call) };
    } catch (err) {
      const { code, message, data } = err as { code?: number; message?: string; data?: unknown };
      return {
        jsonrpc: '2.0',
        id: call.id ?? null,
        error: { code: code ?? -32603, message: message ?? String(err), data },
      };
    }
  };
  const handle = async (body: string) => {
    const parsed = JSON.parse(body);
    const reply = Array.isArray(parsed) ? await Promise.all(parsed.map(answer)) : await answer(parsed);
    return JSON.stringify(reply);
  };
  const url = await route('l1', async body => ({ status: 200, body: await handle(body) }));

  const viewOf = (index: number): LightL1 => {
    const view = views[index];
    if (!view) throw new Error(`The L1 fixture has no rollup ${index}`);
    const { fixture } = view;
    return {
      get chain() {
        return chain;
      },
      url,
      fixture,
      async newInboxMessages() {
        const head = BigInt(chain.head.header.number);
        if (head <= view.scanned) return { messages: [], through: view.scanned };
        const logs = await view.inbox.getMessageSentEvents(view.scanned + 1n, head);
        const messages = logs.map(log => ({
          index: log.args.index,
          leaf: log.args.leaf,
          l1BlockNumber: log.l1BlockNumber,
          inboxRollingHash: log.args.inboxRollingHash,
        }));
        return { messages, through: head };
      },
      inboxScanned(through) {
        if (through > view.scanned) view.scanned = through;
      },
      hasUnscannedBlocks: () => BigInt(chain.head.header.number) > view.scanned,
      get outbox() {
        return view.outbox;
      },
      settleCheckpoint: (checkpoint, archiveRoot, outHash, timestamp) =>
        provider.exclusive(async () => {
          const word = (v: bigint) => `0x${v.toString(16).padStart(64, '0')}` as const;
          const rollup = fixture.addresses.rollupAddress! as `0x${string}`;
          const stf = hexToBigInt(RollupContract.stfStorageSlot as `0x${string}`);
          const archiveSlot = hexToBigInt(
            keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [checkpoint, stf + 1n])),
          );
          await chain.setStorageAt(rollup, archiveSlot, word(archiveRoot));
          await chain.setStorageAt(rollup, stf, word(RollupContract.packChainTips(checkpoint, checkpoint)));
          if (outHash !== 0n)
            await chain.setStorageAt(
              fixture.addresses.outboxAddress! as `0x${string}`,
              OutboxContract.getEpochRootStorageSlot(checkpoint as never, 1),
              word(outHash),
            );
          if (timestamp > Number(chain.head.header.timestamp)) chain.setNextBlockTimestamp(timestamp);
          await mineEmpty();
        }),
      warpTo: (timestamp: number) =>
        provider.exclusive(async () => {
          if (Number(chain.head.header.timestamp) >= timestamp) return;
          chain.setNextBlockTimestamp(timestamp);
          await mineEmpty();
        }),
      snapshot: () => ({ chain: chain.dump(), scanned: view.scanned.toString() }),
      async restore(next) {
        use(await L1Chain.load(next.chain), BigInt(next.scanned));
      },
      handle,
      rollup: viewOf,
      close: async () => void unroute(url),
    };
  };
  return viewOf(0);
}
