import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { computeSiloedWithdrawalMessageHashesTag } from '@oxide/oxide-lib/da_extractors.js';
import { computeWithdrawalId } from '@oxide/oxide-lib/hash.js';

import { describe, expect, it } from '@jest/globals';
import type { Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { L2_TOKEN, PORTAL, blockData, entry, manifestOf } from './test_helpers.js';
import {
  type WithdrawalMatchState,
  emptyWithdrawalMatchState,
  parseWithdrawalMatchState,
  updateWithdrawalMatches,
} from './withdrawal_matches.js';

const NOW = 1_700_000_000;

describe('updateWithdrawalMatches', () => {
  it('starts the L1 cursor at the finalized block and records burns', async () => {
    const burn = await burnLog(50);
    const { result, store } = await run(emptyWithdrawalMatchState(), { logs: [burn.log], claims: [] });

    expect(result.value.get('v1')).toBe(0);
    expect(store.state).toEqual({
      schemaVersion: 1,
      l1BlockByLabel: { v1: 1_000 },
      l2BlockByToken: { [L2_TOKEN]: 100 },
      burns: { [burn.id]: NOW - 60 },
    });
  });

  it('matches a withdrawal to its burn and counts one without a burn', async () => {
    const burn = await burnLog(50);
    const state = { ...emptyWithdrawalMatchState(), l1BlockByLabel: { v1: 990 } };
    const orphan = Fr.random().toString() as Hex;
    const { result, store, client } = await run(state, {
      logs: [burn.log],
      claims: [claim(burn.id), claim(orphan), { args: { flow: 2, nullifier: orphan } }],
    });

    expect(result.value.get('v1')).toBe(1);
    expect(store.state.burns).toEqual({});
    expect(store.state.l1BlockByLabel).toEqual({ v1: 1_000 });
    expect(client.logQueries).toEqual([{ fromBlock: 991n, toBlock: 1_000n }]);
  });

  it('matches a burn that an earlier run recorded', async () => {
    const id = Fr.random().toString() as Hex;
    const state = {
      ...emptyWithdrawalMatchState(),
      l1BlockByLabel: { v1: 990 },
      l2BlockByToken: { [L2_TOKEN]: 100 },
      burns: { [id]: NOW - 600 },
    };
    const { result, node } = await run(state, { logs: [], claims: [claim(id)] });

    expect(result.value.get('v1')).toBe(0);
    expect(node.queries).toEqual([]);
  });

  it('drops a burn after the TTL', async () => {
    const state = { ...emptyWithdrawalMatchState(), burns: { '0x01': NOW - 1_209_601 } };
    const { store } = await run(state, { logs: [], claims: [] });

    expect(store.state.burns).toEqual({});
  });
});

describe('parseWithdrawalMatchState', () => {
  it('round-trips a saved state', () => {
    const state = { ...emptyWithdrawalMatchState(), l1BlockByLabel: { v1: 7 }, burns: { '0x01': 3 } };

    expect(parseWithdrawalMatchState(JSON.stringify(state), 's3://b/k')).toEqual(state);
  });

  it('rejects another schema', () => {
    expect(() => parseWithdrawalMatchState('{"schemaVersion":2}', 's3://b/k')).toThrow(
      's3://b/k is not a version 1 withdrawal match state',
    );
  });
});

type Claim = { args: { flow: number; nullifier: Hex } };

function claim(id: Hex): Claim {
  return { args: { flow: 0, nullifier: id } };
}

async function burnLog(block: number) {
  const txHash = TxHash.random();
  const messageHash = Fr.random();
  const tag = await computeSiloedWithdrawalMessageHashesTag(AztecAddress.fromStringUnsafe(L2_TOKEN));
  return {
    id: computeWithdrawalId(txHash, messageHash).toString().toLowerCase() as Hex,
    log: { logData: [tag, messageHash], blockNumber: block, blockTimestamp: BigInt(NOW - 60), txHash },
  };
}

async function run(initial: WithdrawalMatchState, args: { logs: unknown[]; claims: Claim[] }) {
  const store = {
    state: initial,
    load: () => Promise.resolve(structuredClone(initial)),
    save: (state: WithdrawalMatchState) => Promise.resolve(void (store.state = state)),
  };
  const node = fakeNode(args.logs);
  const client = fakeClient(args.claims);
  const result = await updateWithdrawalMatches({
    client: client as unknown as PublicClient,
    manifest: manifestOf([entry()]),
    nodes: new Map([['v1', node]]),
    store,
    lookbackBlocks: 20_000,
    nowSeconds: NOW,
  });
  return { result, store, node, client };
}

function fakeNode(logs: unknown[]) {
  const queries: { fromBlock: number; toBlock: number }[] = [];
  const node = {
    queries,
    getBlockData: () => Promise.resolve(blockData(100)),
    getPrivateLogsByTags: (query: { fromBlock: number; toBlock: number }) => {
      queries.push({ fromBlock: query.fromBlock, toBlock: query.toBlock });
      return Promise.resolve([logs]);
    },
  };
  return node as typeof node & ObserverNode;
}

function fakeClient(claims: Claim[]) {
  const logQueries: { fromBlock: bigint; toBlock: bigint }[] = [];
  return {
    logQueries,
    getBlock: () => Promise.resolve({ number: 1_000n }),
    getLogs: (query: { address: string[]; fromBlock: bigint; toBlock: bigint }) => {
      expect(query.address).toEqual([PORTAL]);
      logQueries.push({ fromBlock: query.fromBlock, toBlock: query.toBlock });
      return Promise.resolve(claims);
    },
  };
}
