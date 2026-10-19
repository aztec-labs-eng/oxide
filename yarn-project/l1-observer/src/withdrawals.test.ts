import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { computeWithdrawalId } from '@oxide/oxide-lib/withdrawal_hash.js';
import { computeSiloedWithdrawalMessageHashesTag } from '@oxide/oxide-lib/withdrawal_message_hashes_log.js';

import { describe, expect, it } from '@jest/globals';
import type { Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { parseManifest } from './deployment_manifest.js';
import {
  L2_TOKEN,
  MANIFEST_URL,
  blockData,
  deploymentOf,
  entry,
  manifestOf,
  releasesDocument,
} from './test_helpers.js';
import { readUnclaimedWithdrawals } from './withdrawals.js';

const NOW = 1_700_000_000;
const PROVEN_TIP = 100;
const CONFIG = { lookbackBlocks: 20_000, stuckAfterSeconds: 7_200 };
const l2Token = AztecAddress.fromStringUnsafe(L2_TOKEN);
const OTHER_L2_TOKEN = `0x${'22'.repeat(32)}`;

describe('readUnclaimedWithdrawals', () => {
  it('counts the proven withdrawals that are unspent on the portal and older than the threshold', async () => {
    const claimed = await initiation({ withdrawalCount: 1, age: 10_000 });
    const young = await initiation({ withdrawalCount: 1, age: 600 });
    const stuck = await initiation({ withdrawalCount: 2, age: 9_000 });
    const older = await initiation({ withdrawalCount: 1, age: 12_000 });
    const node = fakeNode([claimed.log, young.log, stuck.log, older.log]);

    const { value: result } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [claimed.withdrawalIds[0], stuck.withdrawalIds[1]] }) as unknown as PublicClient,
      manifest: manifestOf([entry()]),
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([['v1', { count: 2, oldestAgeSeconds: 12_000 }]]);
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: PROVEN_TIP + 1, tag: await tagOf(l2Token) }]);
  });

  it('adds the withdrawals of every bridge of a label', async () => {
    const otherToken = AztecAddress.fromStringUnsafe(OTHER_L2_TOKEN);
    const first = await initiation({ withdrawalCount: 1, age: 8_000 });
    const second = await initiation({ withdrawalCount: 2, age: 11_000, token: otherToken });
    const node = fakeNode([first.log, second.log]);
    const manifest = parseManifest(
      MANIFEST_URL,
      releasesDocument([
        deploymentOf(entry(), entry({ portal: '0x0000000000000000000000000000000000000201', l2Token: OTHER_L2_TOKEN })),
      ]),
    );

    const { value: result } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [] }) as unknown as PublicClient,
      manifest,
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([['v1', { count: 3, oldestAgeSeconds: 11_000 }]]);
    expect(node.queries.map(query => query.tag)).toEqual([await tagOf(l2Token), await tagOf(otherToken)]);
  });

  it('scans a frozen portal only up to the last block of its freeze checkpoint', async () => {
    const node = fakeNode([], { number: 7, startBlock: 41, blockCount: 20 });

    const { value: result } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [], frozenAtCheckpoint: 7 }) as unknown as PublicClient,
      manifest: manifestOf([entry()]),
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([['v1', { count: 0, oldestAgeSeconds: 0 }]]);
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: 61, tag: await tagOf(l2Token) }]);
  });
});

function tagOf(token: AztecAddress): Promise<Fr> {
  return computeSiloedWithdrawalMessageHashesTag(token);
}

async function initiation(args: { withdrawalCount: number; age: number; token?: AztecAddress }) {
  const txHash = TxHash.random();
  const messageHashes = Array.from({ length: args.withdrawalCount }, () => Fr.random());
  return {
    withdrawalIds: messageHashes.map(hash => computeWithdrawalId(txHash, hash).toString() as Hex),
    log: {
      logData: [await tagOf(args.token ?? l2Token), ...messageHashes],
      blockTimestamp: BigInt(NOW - args.age),
      txHash,
    },
  };
}

type FakeLog = { logData: Fr[]; blockTimestamp: bigint; txHash: TxHash };

type FakeCheckpoint = { number: number; startBlock: number; blockCount: number };

function fakeNode(logs: FakeLog[], checkpoint?: FakeCheckpoint) {
  const queries: { fromBlock: number; toBlock: number; tag: Fr }[] = [];
  const node = {
    queries,
    getBlockData: (tag: string) => {
      expect(tag).toBe('proven');
      return Promise.resolve(blockData(PROVEN_TIP));
    },
    getCheckpoint: (number: number) => {
      expect(number).toBe(checkpoint?.number);
      return Promise.resolve(checkpoint && { startBlock: checkpoint.startBlock, blockCount: checkpoint.blockCount });
    },
    getPrivateLogsByTags: (query: { tags: { value: Fr }[]; fromBlock: number; toBlock: number }) => {
      const [tag] = query.tags;
      queries.push({ fromBlock: query.fromBlock, toBlock: query.toBlock, tag: tag.value });
      return Promise.resolve([logs.filter(log => log.logData[0].equals(tag.value))]);
    },
  };
  return node as typeof node & ObserverNode;
}

function fakeClient(args: { spent: Hex[]; frozenAtCheckpoint?: number }) {
  return {
    readContract: (call: { functionName: string; args?: unknown[] }) => {
      if (call.functionName === '$frozen') {
        return Promise.resolve(args.frozenAtCheckpoint !== undefined);
      }
      if (call.functionName === '$freezeCheckpointNumber') {
        return Promise.resolve(BigInt(args.frozenAtCheckpoint!));
      }
      const [withdrawalId] = call.args as [Hex];
      return Promise.resolve(args.spent.includes(withdrawalId));
    },
  };
}
