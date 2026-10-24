import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { MULTICALL3_ADDRESS } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import {
  type PublishedWithdrawal,
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
} from '@oxide/oxide-lib/published_withdrawal.js';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { L2_TOKEN, PORTAL, blockData, entry, manifestOf } from './test_helpers.js';
import { type UnclaimedWithdrawals, countUnmatched, readUnclaimedWithdrawals } from './withdrawals.js';

const NOW = 1_700_000_000;
const PROVEN_TIP = 100;
const CHECKPOINTED_TIP = 120;
const CONFIG = { lookbackBlocks: 20_000, stuckAfterSeconds: 7_200 };
const ROLLUP = '0x00000000000000000000000000000000000000aa' as Address;
const L1_HEAD = 10_000n;
const PROOF_WINDOW_L1_BLOCKS = 384n;
const l2Token = AztecAddress.fromStringUnsafe(L2_TOKEN);
const NONE = { count: 0, oldestAgeSeconds: 0 };
const OTHER_PORTAL = '0x0000000000000000000000000000000000000201' as Address;

describe('countUnmatched', () => {
  it('counts the claimed withdrawals of a label that have no initiation and defers those of a failed label', () => {
    const initiated = { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals;
    const claimed = [
      { portal: PORTAL, id: '0xAA' as Hex },
      { portal: PORTAL, id: '0xbb' as Hex },
      { portal: OTHER_PORTAL, id: '0xcc' as Hex },
    ];

    const result = countUnmatched(manifestOf([entry(), entry({ portal: OTHER_PORTAL, label: 'v2' })]), claimed, {
      nodes: { connected: new Set(['v1', 'v2']), failed: new Set() },
      withdrawals: new Map([['v1', initiated]]),
    });

    expect(result).toEqual({ counts: new Map([['v1', 1]]), deferred: [claimed[2]] });
  });

  it('skips the claimed withdrawals of a label that has no Aztec node URL parameter', () => {
    const initiated = { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals;
    const claimed = [
      { portal: PORTAL, id: '0xbb' as Hex },
      { portal: OTHER_PORTAL, id: '0xcc' as Hex },
    ];

    const result = countUnmatched(manifestOf([entry(), entry({ portal: OTHER_PORTAL, label: 'v2' })]), claimed, {
      nodes: { connected: new Set(['v1']), failed: new Set() },
      withdrawals: new Map([['v1', initiated]]),
    });

    expect(result).toEqual({ counts: new Map([['v1', 1]]), deferred: [] });
  });

  it('defers the claimed withdrawals of a label whose Aztec node failed', () => {
    const initiated = { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals;
    const claimed = [
      { portal: PORTAL, id: '0xbb' as Hex },
      { portal: OTHER_PORTAL, id: '0xcc' as Hex },
    ];

    const result = countUnmatched(manifestOf([entry(), entry({ portal: OTHER_PORTAL, label: 'v2' })]), claimed, {
      nodes: { connected: new Set(['v1']), failed: new Set(['v2']) },
      withdrawals: new Map([['v1', initiated]]),
    });

    expect(result).toEqual({ counts: new Map([['v1', 1]]), deferred: [claimed[1]] });
  });

  it('defers every claimed withdrawal when the whole nodes check fails', () => {
    const claimed = [
      { portal: PORTAL, id: '0xbb' as Hex },
      { portal: OTHER_PORTAL, id: '0xcc' as Hex },
    ];

    const result = countUnmatched(manifestOf([entry(), entry({ portal: OTHER_PORTAL, label: 'v2' })]), claimed, {
      nodes: { failed: new Set() },
      withdrawals: new Map(),
    });

    expect(result).toEqual({ counts: new Map(), deferred: claimed });
  });

  it('defers no claim when every claimed withdrawal has a label result', () => {
    const initiated = { initiated: new Set(['0xaa']) } as UnclaimedWithdrawals;

    const result = countUnmatched(manifestOf([entry()]), [{ portal: PORTAL, id: '0xaa' as Hex }], {
      nodes: { connected: new Set(['v1']), failed: new Set() },
      withdrawals: new Map([['v1', initiated]]),
    });

    expect(result).toEqual({ counts: new Map([['v1', 0]]), deferred: [] });
  });
});

describe('readUnclaimedWithdrawals', () => {
  it('counts the proven burns that are unspent on the portal and older than the threshold', async () => {
    const claimed = await burn({ amount: 5n, age: 10_000, block: 10 });
    const young = await burn({ amount: 7n, age: 600, block: 99 });
    const stuck = await burn({ amount: 11n, age: 9_000, block: 40 });
    const older = await burn({ amount: 13n, age: 12_000, block: 20 });
    const node = fakeNode([claimed.log, young.log, stuck.log, older.log]);
    const client = fakeClient({ spent: [claimed.withdrawalId] });

    const { value: result } = await read({ node, client });

    expect(result.get('v1')!.unclaimed).toEqual({ count: 2, volume: 24n, oldestAgeSeconds: 12_000 });
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: CHECKPOINTED_TIP + 1, tag: await tagOf(l2Token) }]);
    expect(client.spentReads).toEqual([4]);
    expect(result.get('v1')!.initiated.size).toBe(4);
  });

  it('counts a burn above the proven tip as unproven, from its block timestamp', async () => {
    const proven = await burn({ amount: 5n, age: 9_000, block: PROVEN_TIP });
    const unproven = await burn({ amount: 7n, age: 3_000, block: PROVEN_TIP + 1 });
    const sibling = await burn({ amount: 9n, age: 3_000, block: PROVEN_TIP + 1 });
    const newer = await burn({ amount: 11n, age: 100, block: CHECKPOINTED_TIP });
    const node = fakeNode([proven.log, unproven.log, sibling.log, newer.log]);
    const client = fakeClient({ spent: [proven.withdrawalId] });

    const { value: result } = await read({ node, client });

    expect(result.get('v1')).toMatchObject({
      unclaimed: { ...NONE, volume: 0n },
      claimableUnclaimed: NONE,
      unproven: { count: 3, oldestAgeSeconds: 3_000 },
    });
    expect(client.spentReads).toEqual([1]);
  });

  it('ages a claimable withdrawal from the first L1 proof that covers its checkpoint', async () => {
    const stuck = await burn({ amount: 5n, age: 20_000, block: 50 });
    const sibling = await burn({ amount: 7n, age: 20_000, block: 50 });
    const fresh = await burn({ amount: 11n, age: 9_000, block: 90 });
    const node = fakeNode([stuck.log, sibling.log, fresh.log], { publishedAt: { 50: 1_000n, 90: 1_200n } });
    const client = fakeClient({
      spent: [],
      proofs: [
        { l1Block: 1_050n, checkpoint: 40n, timestamp: NOW - 12_000 },
        { l1Block: 1_100n, checkpoint: 60n, timestamp: NOW - 9_000 },
        { l1Block: 1_150n, checkpoint: 80n, timestamp: NOW - 8_000 },
        { l1Block: 1_300n, checkpoint: 95n, timestamp: NOW - 600 },
      ],
    });

    const { value: result } = await read({ node, client });

    expect(result.get('v1')!.claimableUnclaimed).toEqual({ count: 2, oldestAgeSeconds: 9_000 });
    expect(result.get('v1')!.unclaimed).toEqual({ count: 3, volume: 23n, oldestAgeSeconds: 20_000 });
    expect(client.logQueries).toEqual([
      { fromBlock: 1_200n, toBlock: 1_200n + PROOF_WINDOW_L1_BLOCKS },
      { fromBlock: 1_000n, toBlock: 1_000n + PROOF_WINDOW_L1_BLOCKS },
    ]);
  });

  it('still publishes unclaimed and unproven when no L1 proof covers a stuck burn', async () => {
    const stuck = await burn({ amount: 5n, age: 20_000, block: 50 });
    const unproven = await burn({ amount: 7n, age: 3_000, block: PROVEN_TIP + 5 });
    const node = fakeNode([stuck.log, unproven.log]);
    const client = fakeClient({ spent: [], proofs: [] });

    const { value: result, failures } = await read({ node, client });

    expect(result.get('v1')).toMatchObject({
      unclaimed: { count: 1, volume: 5n, oldestAgeSeconds: 20_000 },
      claimableUnclaimed: undefined,
      unproven: { count: 1, oldestAgeSeconds: 3_000 },
    });
    expect(failures.map(failure => failure.label)).toEqual(['v1']);
  });

  it('fails only the claimable value when the proof is above the L1 RPC head', async () => {
    const stuck = await burn({ amount: 5n, age: 20_000, block: 50 });
    const node = fakeNode([stuck.log], { publishedAt: { 50: 1_000n } });
    const client = fakeClient({
      spent: [],
      l1Head: 1_100n,
      proofs: [{ l1Block: 1_200n, checkpoint: 50n, timestamp: NOW - 9_000 }],
    });

    const { value: result, failures } = await read({ node, client });

    expect(result.get('v1')!.unclaimed).toEqual({ count: 1, volume: 5n, oldestAgeSeconds: 20_000 });
    expect(result.get('v1')!.claimableUnclaimed).toBeUndefined();
    expect(client.logQueries).toEqual([{ fromBlock: 1_000n, toBlock: 1_100n }]);
    expect(failures).toHaveLength(1);
  });

  it.each([
    ['younger than the threshold', 600, false],
    ['spent', 20_000, true],
  ])('does not search for proofs when the only proven burn is %s', async (_, age, isSpent) => {
    const proven = await burn({ amount: 5n, age, block: 50 });
    const client = fakeClient({ spent: isSpent ? [proven.withdrawalId] : [] });

    const { value: result, failures } = await read({ node: fakeNode([proven.log]), client });

    expect(result.get('v1')).toMatchObject({
      unclaimed: { ...NONE, volume: 0n },
      claimableUnclaimed: NONE,
      unproven: NONE,
    });
    expect(client.logQueries).toEqual([]);
    expect(failures).toEqual([]);
  });

  it('scans up to the proven tip when the node reads it above the checkpointed tip', async () => {
    const stuck = await burn({ amount: 5n, age: 9_000, block: CHECKPOINTED_TIP + 5 });
    const node = fakeNode([stuck.log], { provenTip: CHECKPOINTED_TIP + 10 });

    const { value: result } = await read({ node, client: fakeClient({ spent: [] }) });

    expect(result.get('v1')!.unclaimed).toEqual({ count: 1, volume: 5n, oldestAgeSeconds: 9_000 });
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: CHECKPOINTED_TIP + 11, tag: await tagOf(l2Token) }]);
  });

  it('still publishes unclaimed and reports a failure when the checkpointed tip read fails', async () => {
    const stuck = await burn({ amount: 1n, age: 20_000, block: 50 });
    const unproven = await burn({ amount: 1n, age: 3_000, block: PROVEN_TIP + 5 });
    const node = fakeNode([stuck.log, unproven.log], { checkpointedFails: true });

    const { value: result, failures } = await read({ node, client: fakeClient({ spent: [] }) });

    expect(result.get('v1')).toMatchObject({
      unclaimed: { count: 1, oldestAgeSeconds: 20_000 },
      claimableUnclaimed: NONE,
    });
    expect(result.get('v1')?.unproven).toBeUndefined();
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: PROVEN_TIP + 1, tag: await tagOf(l2Token) }]);
    expect(failures.map(failure => failure.label)).toEqual(['v1']);
  });

  it('scans a frozen portal only up to the last block of its freeze checkpoint', async () => {
    const node = fakeNode([], { freeze: { number: 7, startBlock: 41, blockCount: 20 } });

    const { value: result } = await read({ node, client: fakeClient({ spent: [], frozenAtCheckpoint: 7 }) });

    expect(result.get('v1')).toMatchObject({
      unclaimed: { ...NONE, volume: 0n },
      claimableUnclaimed: NONE,
      unproven: NONE,
    });
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: 61, tag: await tagOf(l2Token) }]);
  });

  it('counts a burn below a freeze checkpoint above the proven tip as unproven', async () => {
    const unproven = await burn({ amount: 5n, age: 4_000, block: 105 });
    const node = fakeNode([unproven.log], { freeze: { number: 9, startBlock: 101, blockCount: 10 } });

    const { value: result } = await read({ node, client: fakeClient({ spent: [], frozenAtCheckpoint: 9 }) });

    expect(result.get('v1')!.unproven).toEqual({ count: 1, oldestAgeSeconds: 4_000 });
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: 111, tag: await tagOf(l2Token) }]);
  });
});

function read(args: { node: ReturnType<typeof fakeNode>; client: ReturnType<typeof fakeClient> }) {
  return readUnclaimedWithdrawals({
    client: args.client as unknown as PublicClient,
    manifest: manifestOf([entry()]),
    nodes: new Map([['v1', args.node]]),
    config: CONFIG,
    nowSeconds: NOW,
  });
}

function tagOf(token: AztecAddress): Promise<Fr> {
  return computeSiloedWithdrawalTag(token);
}

async function burn(args: { amount: bigint; age: number; block: number }) {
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
    l2Token,
    portal: EthAddress.fromString(PORTAL),
    rollupVersion: 3n,
    chainId: 11155111n,
  });
  const w = withdrawal;
  const logData = [
    await tagOf(l2Token),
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
    log: { logData, blockNumber: args.block, blockTimestamp: BigInt(NOW - args.age), txHash },
  };
}

type FakeLog = { logData: Fr[]; blockNumber: number; blockTimestamp: bigint; txHash: TxHash };

type FakeCheckpoint = { number: number; startBlock: number; blockCount: number };

function fakeNode(
  logs: FakeLog[],
  args: {
    freeze?: FakeCheckpoint;
    publishedAt?: Record<number, bigint>;
    provenTip?: number;
    checkpointedFails?: boolean;
  } = {},
) {
  const queries: { fromBlock: number; toBlock: number; tag: Fr }[] = [];
  const tips: Record<string, number> = { proven: args.provenTip ?? PROVEN_TIP, checkpointed: CHECKPOINTED_TIP };
  const node = {
    queries,
    getBlockData: (block: string | number) => {
      if (block === 'checkpointed' && args.checkpointedFails) {
        return Promise.reject(new Error('the node rejects the checkpointed tag'));
      }
      return Promise.resolve(
        typeof block === 'string' ? blockData(tips[block]) : { ...blockData(block), checkpointNumber: block },
      );
    },
    getCheckpoint: (number: number, options?: { includeL1PublishInfo?: boolean }) => {
      if (options?.includeL1PublishInfo) {
        return Promise.resolve({ l1: { published: true, blockNumber: args.publishedAt?.[number] ?? 1_000n } });
      }
      expect(number).toBe(args.freeze?.number);
      return Promise.resolve(args.freeze && { startBlock: args.freeze.startBlock, blockCount: args.freeze.blockCount });
    },
    getL1Constants: () =>
      Promise.resolve({ proofSubmissionEpochs: 1, epochDuration: 32, slotDuration: 72, ethereumSlotDuration: 12 }),
    getPrivateLogsByTags: (query: { tags: { value: Fr }[]; fromBlock: number; toBlock: number }) => {
      const [tag] = query.tags;
      queries.push({ fromBlock: query.fromBlock, toBlock: query.toBlock, tag: tag.value });
      const inRange = (log: FakeLog) => log.blockNumber >= query.fromBlock && log.blockNumber < query.toBlock;
      return Promise.resolve([logs.filter(log => log.logData[0].equals(tag.value) && inRange(log))]);
    },
  };
  return node as typeof node & ObserverNode;
}

type FakeProof = { l1Block: bigint; checkpoint: bigint; timestamp: number };

type ContractCall = { address: Address; functionName: string; args?: unknown[] };

function fakeClient(args: { spent: Hex[]; frozenAtCheckpoint?: number; proofs?: FakeProof[]; l1Head?: bigint }) {
  const spentReads: number[] = [];
  const logQueries: { fromBlock: bigint; toBlock: bigint }[] = [];
  const proofs = args.proofs ?? [{ l1Block: 1_000n, checkpoint: 1_000n, timestamp: NOW }];
  const readOne = (call: ContractCall): unknown => {
    switch (call.functionName) {
      case '$frozen':
        return args.frozenAtCheckpoint !== undefined;
      case '$freezeCheckpointNumber':
        return BigInt(args.frozenAtCheckpoint ?? 0);
      case 'ROLLUP':
        return ROLLUP;
      default:
        return args.spent.includes(call.args![0] as Hex);
    }
  };
  return {
    spentReads,
    logQueries,
    multicall: (call: { contracts: ContractCall[]; multicallAddress: Address }) => {
      expect(call.multicallAddress).toBe(MULTICALL3_ADDRESS);
      if (call.contracts[0]?.functionName === '$isWithdrawalSpent') {
        spentReads.push(call.contracts.length);
      }
      return Promise.resolve(call.contracts.map(contract => ({ status: 'success', result: readOne(contract) })));
    },
    getBlockNumber: () => Promise.resolve(args.l1Head ?? L1_HEAD),
    getLogs: (query: { address: Address; fromBlock: bigint; toBlock: bigint }) => {
      expect(query.address).toBe(ROLLUP);
      logQueries.push({ fromBlock: query.fromBlock, toBlock: query.toBlock });
      return Promise.resolve(
        proofs
          .filter(proof => proof.l1Block >= query.fromBlock && proof.l1Block <= query.toBlock)
          .map(proof => ({ blockNumber: proof.l1Block, args: { checkpointNumber: proof.checkpoint } })),
      );
    },
    getBlock: ({ blockNumber }: { blockNumber: bigint }) =>
      Promise.resolve({ timestamp: BigInt(proofs.find(proof => proof.l1Block === blockNumber)!.timestamp) }),
  };
}
