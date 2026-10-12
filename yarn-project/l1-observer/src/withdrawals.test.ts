import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import {
  type PublishedWithdrawal,
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
} from '@oxide/oxide-lib/published_withdrawal.js';

import { describe, expect, it } from '@jest/globals';
import type { Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { L2_TOKEN, PORTAL, blockData, entry, manifestOf } from './test_helpers.js';
import { readUnclaimedWithdrawals } from './withdrawals.js';

const OTHER_PORTAL = '0x0000000000000000000000000000000000000102';
const OTHER_L2_TOKEN = `0x${'22'.repeat(32)}`;
const NOW = 1_700_000_000;
const PROVEN_TIP = 100;
const CONFIG = { lookbackBlocks: 20_000, stuckAfterSeconds: 7_200 };
const l2Token = AztecAddress.fromStringUnsafe(L2_TOKEN);

describe('readUnclaimedWithdrawals', () => {
  it('counts the proven burns that are unspent on the portal and older than the threshold', async () => {
    const claimed = await burn({ amount: 5n, age: 10_000 });
    const young = await burn({ amount: 7n, age: 600 });
    const stuck = await burn({ amount: 11n, age: 9_000 });
    const older = await burn({ amount: 13n, age: 12_000 });
    const node = fakeNode([claimed.log, young.log, stuck.log, older.log]);

    const { value: result } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [claimed.withdrawalId] }) as unknown as PublicClient,
      manifest: manifestOf([entry()]),
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([['v1', { count: 2, volumeByPortal: { [PORTAL]: 24n }, oldestAgeSeconds: 12_000 }]]);
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: PROVEN_TIP + 1, tag: await tagOf(l2Token) }]);
  });

  it('adds up the entries of one label and keeps the volume of each portal apart', async () => {
    const otherToken = AztecAddress.fromStringUnsafe(OTHER_L2_TOKEN);
    const first = await burn({ amount: 5n, age: 9_000 });
    const second = await burn({ amount: 7n, age: 12_000, context: { l2Token: otherToken, portal: OTHER_PORTAL } });
    const node = fakeNode([first.log, second.log]);

    const { value: result } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [] }) as unknown as PublicClient,
      manifest: manifestOf([entry(), entry({ portal: OTHER_PORTAL, l2Token: OTHER_L2_TOKEN })]),
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([
      ['v1', { count: 2, volumeByPortal: { [PORTAL]: 5n, [OTHER_PORTAL]: 7n }, oldestAgeSeconds: 12_000 }],
    ]);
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

    expect([...result]).toEqual([['v1', { count: 0, volumeByPortal: { [PORTAL]: 0n }, oldestAgeSeconds: 0 }]]);
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: 61, tag: await tagOf(l2Token) }]);
  });
});

function tagOf(token: AztecAddress): Promise<Fr> {
  return computeSiloedWithdrawalTag(token);
}

async function burn(args: { amount: bigint; age: number; context?: { l2Token: AztecAddress; portal: string } }) {
  const token = args.context?.l2Token ?? l2Token;
  const portal = args.context?.portal ?? PORTAL;
  const withdrawal: PublishedWithdrawal = {
    executor: EthAddress.random(),
    userPayloadHash: Fr.random(),
    amount: args.amount,
    proverTip: 0n,
    randomness: Fr.random(),
    recipient: EthAddress.random(),
    relayerTip: 0n,
    signature: { sLo: Fr.ZERO, sHi: Fr.ZERO, rLo: Fr.ZERO, rHi: Fr.ZERO },
  };
  const txHash = TxHash.random();
  const messageHash = computeWithdrawalMessageHash({
    withdrawal,
    l2Token: token,
    portal: EthAddress.fromString(portal),
    rollupVersion: 3n,
    chainId: 11155111n,
  });
  const w = withdrawal;
  const logData = [
    await tagOf(token),
    w.executor.toField(),
    w.userPayloadHash,
    new Fr(w.amount),
    new Fr(w.proverTip),
    w.randomness,
    w.recipient.toField(),
    new Fr(w.relayerTip),
    w.signature.sLo,
    w.signature.sHi,
    w.signature.rLo,
    w.signature.rHi,
  ];
  return {
    withdrawalId: computeWithdrawalId(txHash, messageHash).toString() as Hex,
    log: { logData, blockTimestamp: BigInt(NOW - args.age), txHash },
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
