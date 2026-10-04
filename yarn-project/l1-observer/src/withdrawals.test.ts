import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { MULTICALL3_ADDRESS } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import {
  type LegacyPublishedWithdrawal,
  type PublishedWithdrawal,
  computeLegacyWithdrawalMessageHash,
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
} from '@oxide/oxide-lib/published_withdrawal.js';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { L2_TOKEN, PORTAL, blockData, entry, manifestOf } from './test_helpers.js';
import { readUnclaimedWithdrawals } from './withdrawals.js';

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

    expect([...result]).toEqual([['v1', { count: 2, volume: 24n, oldestAgeSeconds: 12_000 }]]);
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: PROVEN_TIP + 1, tag: await tagOf(l2Token) }]);
  });

  it('reads the spent flags of all burns in one multicall to the portal', async () => {
    const spent = await burn({ amount: 5n, age: 10_000 });
    const unspent = await burn({ amount: 7n, age: 9_000 });
    const client = fakeClient({ spent: [spent.withdrawalId] });

    const { value: result, failures } = await readUnclaimedWithdrawals({
      client: client as unknown as PublicClient,
      manifest: manifestOf([entry()]),
      nodes: new Map([['v1', fakeNode([spent.log, unspent.log])]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect(failures).toEqual([]);
    expect([...result]).toEqual([['v1', { count: 1, volume: 7n, oldestAgeSeconds: 9_000 }]]);
    expect(client.multicalls).toEqual([[PORTAL, PORTAL]]);
  });

  it('fails the label when the spent read of one burn fails', async () => {
    const ok = await burn({ amount: 5n, age: 10_000 });
    const broken = await burn({ amount: 7n, age: 9_000 });

    const { value: result, failures } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [], failing: [broken.withdrawalId] }) as unknown as PublicClient,
      manifest: manifestOf([entry()]),
      nodes: new Map([['v1', fakeNode([ok.log, broken.log])]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([]);
    expect(failures.map(failure => [failure.label, failure.error.message])).toEqual([['v1', 'execution reverted']]);
  });

  it('reads the withdrawal logs of a token deployed before #873, for example label v4', async () => {
    const claimed = await legacyBurn({ amount: 5n, age: 10_000 });
    const stuck = await legacyBurn({ amount: 11n, age: 9_000 });
    const node = fakeNode([claimed.log, stuck.log]);

    const { value: result } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [claimed.withdrawalId] }) as unknown as PublicClient,
      manifest: manifestOf([entry()]),
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([['v1', { count: 1, volume: 11n, oldestAgeSeconds: 9_000 }]]);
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

    expect([...result]).toEqual([['v1', { count: 0, volume: 0n, oldestAgeSeconds: 0 }]]);
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: 61, tag: await tagOf(l2Token) }]);
  });
});

function tagOf(token: AztecAddress): Promise<Fr> {
  return computeSiloedWithdrawalTag(token);
}

async function burn(args: { amount: bigint; age: number }) {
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
    log: { logData, blockTimestamp: BigInt(NOW - args.age), txHash },
  };
}

async function legacyBurn(args: { amount: bigint; age: number }) {
  const withdrawal: LegacyPublishedWithdrawal = {
    l1Recipient: EthAddress.random(),
    amount: args.amount,
    processorTip: 1n,
    proverTip: 0n,
    randomness: Fr.random(),
    signature: { sLo: Fr.ZERO, sHi: Fr.ZERO, rLo: Fr.ZERO, rHi: Fr.ZERO },
  };
  const txHash = TxHash.random();
  const messageHash = computeLegacyWithdrawalMessageHash({
    withdrawal,
    l2Token,
    portal: EthAddress.fromString(PORTAL),
    rollupVersion: 3n,
    chainId: 11155111n,
  });
  const w = withdrawal;
  const logData = [
    await tagOf(l2Token),
    w.l1Recipient.toField(),
    new Fr(w.amount),
    new Fr(w.processorTip),
    new Fr(w.proverTip),
    w.randomness,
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

type ContractCall = { address: Address; functionName: string; args?: unknown[] };

function fakeClient(args: { spent: Hex[]; failing?: Hex[]; frozenAtCheckpoint?: number }) {
  const multicalls: Address[][] = [];
  return {
    multicalls,
    readContract: (call: ContractCall) => {
      if (call.functionName === '$frozen') {
        return Promise.resolve(args.frozenAtCheckpoint !== undefined);
      }
      if (call.functionName === '$freezeCheckpointNumber') {
        return Promise.resolve(BigInt(args.frozenAtCheckpoint!));
      }
      throw new Error(`unexpected readContract of ${call.functionName}`);
    },
    multicall: (call: { contracts: ContractCall[]; multicallAddress: Address; allowFailure: boolean }) => {
      expect(call.multicallAddress).toBe(MULTICALL3_ADDRESS);
      expect(call.allowFailure).toBe(true);
      multicalls.push(call.contracts.map(contract => contract.address));
      return Promise.resolve(
        call.contracts.map(contract => {
          expect(contract.functionName).toBe('$isWithdrawalSpent');
          const [withdrawalId] = contract.args as [Hex];
          return args.failing?.includes(withdrawalId)
            ? { status: 'failure', error: new Error('execution reverted') }
            : { status: 'success', result: args.spent.includes(withdrawalId) };
        }),
      );
    },
  };
}
