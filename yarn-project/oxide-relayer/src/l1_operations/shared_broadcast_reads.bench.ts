// Benchmark of the node reads of the syncers on one Broadcaster. Two bridges share the Broadcaster, as DAI and sUSDS
// do in v6-prod. `WITHDRAWALS` withdrawals are in an unproven block, half for each bridge. Each syncer scans `POLLS`
// times, and each node read takes `LATENCY_MS`.
//
// It compares syncers that ask the node on each scan with syncers that share the reads of the broadcast txs
// (`SharedBroadcastReads`). The Outbox check of a waiting withdrawal is not in the benchmark: it is the same in the two
// cases.
//
// Not part of CI (`.bench.ts`, not `.test.ts`). Run: yarn workspace @oxide/oxide-relayer run test:bench
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import type { Logger } from '@aztec-labs/foundation/log';
import { sleep } from '@aztec-labs/foundation/sleep';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import type { Tx, TxHash } from '@aztec-labs/stdlib/tx';

import type { PortalDomain } from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { initiationFixture, plainWithdrawalFinalizationData } from './initiation_fixture.js';
import { L1OperationRouter } from './l1_operation_router.js';
import { L1OperationSyncer } from './l1_operation_syncer.js';
import { type BroadcastInclusion, SharedBroadcastReads } from './shared_broadcast_reads.js';
import { WithdrawalCompletion } from './withdrawal_completion.js';

const BRIDGES = ['DAI', 'sUSDS'];
/** Less than one page of logs (`MAX_LOGS_PER_TAG`). */
const WITHDRAWALS = 16;
/** Five minutes of polls at the default interval of 10 s. */
const POLLS = 30;
const LATENCY_MS = 20;

const HEAD = 10;
const PROVEN = 4;
const BROADCAST_BLOCK = 5;
const PAYOUT_TOKEN = EthAddress.random();
const quietLog = { debug: () => {}, info: () => {}, warn: () => {} } as unknown as Logger;

async function portalDomain(): Promise<PortalDomain> {
  return {
    l1Portal: EthAddress.random(),
    l2Token: await AztecAddress.random(),
    teeRegistry: EthAddress.random(),
    rollupVersion: 4n,
    l1ChainId: 1n,
  };
}

/** `WITHDRAWALS` initiation txs on `broadcaster`. Tx `i` sends one withdrawal to the Portal of bridge `i % 2`. */
async function broadcasts(portals: PortalDomain[], broadcaster: AztecAddress) {
  const txs = [];
  for (let i = 0; i < WITHDRAWALS; i++) {
    const withdrawal = plainWithdrawalFinalizationData(EthAddress.random());
    const fixture = await initiationFixture(portals[i % portals.length], [withdrawal], [withdrawal], {
      payoutToken: PAYOUT_TOKEN,
    });
    const calls = (await fixture.node.getTxByHash(fixture.txHash))!
      .getPublicCallRequestsWithCalldata()
      .map(call => ({ ...call, request: { ...call.request, contractAddress: broadcaster } }));
    txs.push({
      txHash: fixture.txHash,
      tx: { getPublicCallRequestsWithCalldata: () => calls } as unknown as Tx,
      txEffect: await fixture.node.getTxEffect(fixture.txHash),
    });
  }
  return txs;
}

/** A node that serves the broadcasts in one unproven block. It counts each read, and answers after `LATENCY_MS`. */
function slowNode(txs: Awaited<ReturnType<typeof broadcasts>>) {
  const reads: Record<string, number> = {};
  const read =
    <A extends unknown[], T>(method: string, answer: (...args: A) => T) =>
    async (...args: A): Promise<T> => {
      reads[method] = (reads[method] ?? 0) + 1;
      await sleep(LATENCY_MS);
      return answer(...args);
    };
  const byHash = new Map(txs.map(tx => [tx.txHash.toString(), tx]));
  const node = {
    getBlockNumber: read('getBlockNumber', (status?: string) => (status === 'proven' ? PROVEN : HEAD)),
    getPublicLogsByTags: read('getPublicLogsByTags', (query: { fromBlock: number; toBlock: number }) => [
      query.fromBlock <= BROADCAST_BLOCK && query.toBlock > BROADCAST_BLOCK
        ? txs.map(({ txHash }) => ({
            logData: [Fr.random()],
            txHash,
            blockNumber: BROADCAST_BLOCK,
            blockHash: BlockHash.ZERO,
          }))
        : [],
    ]),
    getTxByHash: read('getTxByHash', (txHash: TxHash) => byHash.get(txHash.toString())?.tx),
    getTxEffect: read('getTxEffect', (txHash: TxHash) => byHash.get(txHash.toString())?.txEffect),
  };
  return { node: node as unknown as AztecNode, reads };
}

/** Reads that ask the node each time, as a syncer does without `SharedBroadcastReads`. */
function unsharedReads(node: AztecNode): SharedBroadcastReads {
  return {
    getTx: ({ txHash }: BroadcastInclusion) => node.getTxByHash(txHash),
    getTxEffect: ({ txHash }: BroadcastInclusion) => node.getTxEffect(txHash),
    forgetThrough: () => {},
  } as unknown as SharedBroadcastReads;
}

describe('shared broadcast reads benchmark', () => {
  /** The node reads and the time of `POLLS` scans by the syncer of each bridge. */
  async function scan(readsOf: (node: AztecNode) => SharedBroadcastReads) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-broadcast-reads-bench-'));
    const stores = [];
    try {
      const broadcaster = await AztecAddress.random();
      const portals = await Promise.all(BRIDGES.map(() => portalDomain()));
      const { node, reads } = slowNode(await broadcasts(portals, broadcaster));
      const broadcastReads = readsOf(node);
      const router = new L1OperationRouter(quietLog);
      const syncers = [];
      for (const [i, domain] of portals.entries()) {
        const store = await openSqliteStateStore(path.join(dir, `${BRIDGES[i]}.sqlite3`), TEST_RELAYER_DEPLOYMENT);
        stores.push(store);
        const publicConfig = { portal: domain.l1Portal, token: PAYOUT_TOKEN, broadcaster };
        const deployment = { label: BRIDGES[i], publicConfig };
        router.addWorker(deployment);
        router.attachStore(deployment, store);
        const portal = { address: domain.l1Portal, getPortalDomain: () => Promise.resolve(domain) };
        const completion = new WithdrawalCompletion(node, portal as any, domain.l2Token, {} as any, PAYOUT_TOKEN);
        syncers.push(
          new L1OperationSyncer({
            node,
            store,
            broadcaster,
            ownership: router.ownershipFor(deployment),
            withdrawalCompletion: completion,
            payoutTokens: { accepts: () => true },
            broadcastReads,
            watchedTokens: () => [],
            logger: quietLog,
          }),
        );
      }

      const start = performance.now();
      let discovered = 0;
      for (let poll = 0; poll < POLLS; poll++) {
        for (const syncer of syncers) {
          discovered += (await syncer.runOnce()).discovered;
        }
      }
      const seconds = (performance.now() - start) / 1000;
      // Each withdrawal is stored one time, by the syncer of its bridge.
      expect(discovered).toBe(WITHDRAWALS);
      const all = Object.values(reads).reduce((sum, count) => sum + count, 0);
      return { getTxByHash: reads.getTxByHash, getTxEffect: reads.getTxEffect, all, seconds };
    } finally {
      await Promise.all(stores.map(store => store.close()));
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('compares the node reads with and without the shared reads', async () => {
    const unshared = await scan(unsharedReads);
    const shared = await scan(node => new SharedBroadcastReads(node));

    const reduction = (before: number, after: number) => `${Math.round((1 - after / before) * 100)}%`;
    const row = (name: string, of: (result: typeof shared) => number, unit = '') => {
      const [before, after] = [of(unshared), of(shared)];
      const show = (value: number) => (unit ? `${value.toFixed(1)} ${unit}` : `${value}`);
      return `| ${name} | ${show(before)} | ${show(after)} | ${reduction(before, after)} |`;
    };
    console.log(
      [
        `${BRIDGES.join(' and ')} on one Broadcaster, ${WITHDRAWALS} unproven withdrawals, ${POLLS} polls, ` +
          `${LATENCY_MS} ms for each node read`,
        '',
        '| | Ask the node on each scan | Share the reads | Reduction |',
        '|---|---|---|---|',
        row('`getTxByHash`', result => result.getTxByHash),
        row('`getTxEffect`', result => result.getTxEffect),
        row('All node reads', result => result.all),
        row('Time in scans', result => result.seconds, 's'),
      ].join('\n'),
    );

    expect(shared.getTxByHash).toBe(WITHDRAWALS);
    expect(shared.getTxEffect).toBe(WITHDRAWALS);
    expect(shared.all).toBeLessThan(unshared.all);
  }, 300_000);
});
