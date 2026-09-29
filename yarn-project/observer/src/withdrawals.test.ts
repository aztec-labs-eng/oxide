import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import {
  type PublishedWithdrawal,
  computeSiloedWithdrawalTag,
  computeWithdrawalId,
  computeWithdrawalMessageHash,
} from '@oxide/oxide-lib/published_withdrawal.js';

import { beforeAll, describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { type DeploymentManifest, parseManifest } from './deployment_manifest.js';
import { readUnclaimedWithdrawals } from './withdrawals.js';

const NOW = 1_700_000_000;
const PROVEN_TIP = 100;
const CONFIG = { lookbackBlocks: 20_000, stuckAfterSeconds: 7_200 };
const TOKEN = '0x0000000000000000000000000000000000000001' as Address;
const PORTAL_A = '0x00000000000000000000000000000000000000aa' as Address;
const PORTAL_B = '0x00000000000000000000000000000000000000bb' as Address;

let l2TokenA: AztecAddress;
let l2TokenB: AztecAddress;

beforeAll(async () => {
  l2TokenA = await AztecAddress.random();
  l2TokenB = await AztecAddress.random();
});

describe('readUnclaimedWithdrawals', () => {
  it('counts the proven burns that are unspent on the portal and older than the threshold', async () => {
    const manifest = manifestOf([entry(PORTAL_A, l2TokenA)]);
    const claimed = await burn({ label: 'v1', l2Token: l2TokenA, portal: PORTAL_A, amount: 5n, age: 10_000 });
    const young = await burn({ label: 'v1', l2Token: l2TokenA, portal: PORTAL_A, amount: 7n, age: 600 });
    const stuck = await burn({ label: 'v1', l2Token: l2TokenA, portal: PORTAL_A, amount: 11n, age: 9_000 });
    const older = await burn({ label: 'v1', l2Token: l2TokenA, portal: PORTAL_A, amount: 13n, age: 12_000 });
    const node = fakeNode([claimed.log, young.log, stuck.log, older.log]);
    const client = fakeClient({ spent: [claimed.withdrawalId] });

    const { value: result } = await readUnclaimedWithdrawals({
      client: client as unknown as PublicClient,
      manifest,
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([['v1', { count: 2, volume: 24n, oldestAgeSeconds: 12_000 }]]);
    expect(node.queries).toEqual([{ fromBlock: 1, toBlock: PROVEN_TIP + 1, tag: await tagOf(l2TokenA) }]);
    expect(client.spentReads).toHaveLength(4);
  });

  it('scans only the lookback window below the proven tip', async () => {
    const node = fakeNode([]);

    await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [] }) as unknown as PublicClient,
      manifest: manifestOf([entry(PORTAL_A, l2TokenA)]),
      nodes: new Map([['v1', node]]),
      config: { ...CONFIG, lookbackBlocks: 10 },
      nowSeconds: NOW,
    });

    expect(node.queries).toEqual([{ fromBlock: PROVEN_TIP - 9, toBlock: PROVEN_TIP + 1, tag: await tagOf(l2TokenA) }]);
  });

  it('skips a frozen portal and a label without a node', async () => {
    const manifest = manifestOf([entry(PORTAL_A, l2TokenA), entry(PORTAL_B, l2TokenB, 'v2')]);
    const stuck = await burn({ label: 'v1', l2Token: l2TokenA, portal: PORTAL_A, amount: 1n, age: 9_000 });
    const node = fakeNode([stuck.log]);
    const client = fakeClient({ spent: [], frozen: [PORTAL_A] });

    const { value: result } = await readUnclaimedWithdrawals({
      client: client as unknown as PublicClient,
      manifest,
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...result]).toEqual([]);
    expect(node.queries).toEqual([]);
  });

  it('reports one row per entry', async () => {
    const manifest = manifestOf([entry(PORTAL_A, l2TokenA), entry(PORTAL_B, l2TokenB, 'v2')]);
    const a = await burn({ label: 'v1', l2Token: l2TokenA, portal: PORTAL_A, amount: 3n, age: 9_000 });
    const b = await burn({ label: 'v2', l2Token: l2TokenB, portal: PORTAL_B, amount: 4n, age: 8_000 });
    const client = fakeClient({ spent: [] });

    const { value: result } = await readUnclaimedWithdrawals({
      client: client as unknown as PublicClient,
      manifest,
      nodes: new Map([
        ['v1', fakeNode([a.log, b.log])],
        ['v2', fakeNode([a.log, b.log])],
      ]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect(result.get('v1')).toEqual({ count: 1, volume: 3n, oldestAgeSeconds: 9_000 });
    expect(result.get('v2')).toEqual({ count: 1, volume: 4n, oldestAgeSeconds: 8_000 });
  });

  it('fails only the label with a malformed burn log', async () => {
    const manifest = manifestOf([entry(PORTAL_A, l2TokenA)]);
    const node = fakeNode([
      { logData: [await tagOf(l2TokenA), Fr.random()], blockTimestamp: BigInt(NOW), txHash: TxHash.random() },
    ]);

    const { value, failures } = await readUnclaimedWithdrawals({
      client: fakeClient({ spent: [] }) as unknown as PublicClient,
      manifest,
      nodes: new Map([['v1', node]]),
      config: CONFIG,
      nowSeconds: NOW,
    });

    expect([...value.keys()]).toEqual([]);
    expect(failures.map(failure => failure.label)).toEqual(['v1']);
  });
});

function tagOf(l2Token: AztecAddress): Promise<Fr> {
  return computeSiloedWithdrawalTag(l2Token);
}

async function burn(args: { label: string; l2Token: AztecAddress; portal: Address; amount: bigint; age: number }) {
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
    l2Token: args.l2Token,
    portal: EthAddress.fromString(args.portal),
    rollupVersion: 3n,
    chainId: 11155111n,
  });
  const w = withdrawal;
  const logData = [
    await tagOf(args.l2Token),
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

function fakeNode(logs: FakeLog[]) {
  const queries: { fromBlock: number; toBlock: number; tag: Fr }[] = [];
  const node = {
    queries,
    getBlockData: (tag: string) => {
      expect(tag).toBe('proven');
      return Promise.resolve({ header: { globalVariables: { blockNumber: PROVEN_TIP } } });
    },
    getPrivateLogsByTags: (query: { tags: { value: Fr }[]; fromBlock: number; toBlock: number }) => {
      const [tag] = query.tags;
      queries.push({ fromBlock: query.fromBlock, toBlock: query.toBlock, tag: tag.value });
      return Promise.resolve([logs.filter(log => log.logData[0].equals(tag.value))]);
    },
  };
  return node as typeof node & ObserverNode;
}

function fakeClient(args: { spent: Hex[]; frozen?: Address[] }) {
  const spentReads: Hex[] = [];
  return {
    spentReads,
    readContract: (call: { address: Address; functionName: string; args?: unknown[] }) => {
      if (call.functionName === '$frozen') {
        return Promise.resolve((args.frozen ?? []).some(portal => portal.toLowerCase() === call.address.toLowerCase()));
      }
      const [withdrawalId] = call.args as [Hex];
      spentReads.push(withdrawalId);
      return Promise.resolve(args.spent.includes(withdrawalId));
    },
  };
}

function manifestOf(deployments: Record<string, unknown>[]): DeploymentManifest {
  return parseManifest('https://manifests.example/dev.v4.json', { schemaVersion: '4', deployments });
}

function entry(portal: Address, l2Token: AztecAddress, label = 'v1'): Record<string, unknown> {
  return {
    portal,
    label,
    chainId: '11155111',
    token: TOKEN,
    sipaFactory: '0x0000000000000000000000000000000000000004',
    accountFactory: '0x0000000000000000000000000000000000000005',
    nameRegistry: '0x0000000000000000000000000000000000000006',
    depositSubsidy: '0x0000000000000000000000000000000000000007',
    withdrawalSubsidy: '0x0000000000000000000000000000000000000008',
    proverSubsidy: '0x0000000000000000000000000000000000000009',
    fpcFunder: '0x000000000000000000000000000000000000000a',
    l2Token: l2Token.toString(),
    rollupVersion: '3',
  };
}
