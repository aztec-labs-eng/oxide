// TODO: This test became messy but it doesn't make sense to invest in it as it will all change once we have proper
// pagination on `getPrivateLogsByTags` Aztec node endpoint in v5.
import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { MAX_LOGS_PER_TAG } from '@aztec/stdlib/interfaces/api-limit';
import type { TxScopedL2Log } from '@aztec/stdlib/logs';

import { describe, expect, it, jest } from '@jest/globals';

import { fetchSipaBroadcastLogs } from './sipa_broadcaster_log.js';

interface Args {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
}

function buildLogData(args: Args): Fr[] {
  // field 0 is the siloed broadcast tag the kernel prepends; the decoder reads the payload from field 1.
  return [
    Fr.random(),
    args.recipientHash,
    args.recoveryAddress.toField(),
    args.depositPool.toField(),
    args.depositFeeStore.toField(),
  ];
}

function logAt(blockNumber: number, logData: Fr[] = buildLogData(randomArgs())): TxScopedL2Log {
  return { blockNumber, txHash: { toString: () => `0x${blockNumber}` }, logData } as unknown as TxScopedL2Log;
}

function randomArgs(): Args {
  return {
    recipientHash: Fr.random(),
    recoveryAddress: EthAddress.random(),
    depositPool: EthAddress.random(),
    depositFeeStore: EthAddress.random(),
  };
}

function fakeNode(pages: TxScopedL2Log[][]): { node: AztecNode; calls: jest.Mock } {
  const calls = jest.fn((_tags: unknown, page: number = 0) => Promise.resolve([pages[page] ?? []]));
  return { node: { getPrivateLogsByTags: calls } as unknown as AztecNode, calls: calls as unknown as jest.Mock };
}

describe('fetchSipaBroadcastLogs', () => {
  const sipaBroadcaster = AztecAddress.fromBigInt(123n);

  const fetchParams = (overrides: Partial<Parameters<typeof fetchSipaBroadcastLogs>[1]> = {}) => ({
    sipaBroadcaster,
    fromBlock: 0,
    provenBlock: 100,
    fromLogOffset: 0,
    referenceBlock: undefined,
    ...overrides,
  });

  it('decodes the broadcast payload', async () => {
    const args = randomArgs();
    const { node } = fakeNode([[logAt(5, buildLogData(args))]]);
    const { logs } = await fetchSipaBroadcastLogs(node, fetchParams({ fromBlock: 0 }));
    expect(logs).toHaveLength(1);
    expect(logs[0].recipientHash.equals(args.recipientHash)).toBe(true);
    expect(logs[0].recoveryAddress.equals(args.recoveryAddress)).toBe(true);
    expect(logs[0].depositPool.equals(args.depositPool)).toBe(true);
    expect(logs[0].depositFeeStore.equals(args.depositFeeStore)).toBe(true);
    expect(logs[0].blockNumber).toBe(5);
  });

  it('throws on a log too short to hold the payload', async () => {
    const { node } = fakeNode([[logAt(5, [Fr.random(), Fr.random()])]]);
    await expect(fetchSipaBroadcastLogs(node, fetchParams())).rejects.toThrow();
  });

  it('returns logs above fromBlock sorted by block and counts the proven prefix as the offset', async () => {
    const { node } = fakeNode([[logAt(5), logAt(15), logAt(25), logAt(10)]]);
    const { logs, logOffset } = await fetchSipaBroadcastLogs(node, fetchParams({ fromBlock: 8, provenBlock: 15 }));
    expect(logs.map(l => l.blockNumber)).toEqual([10, 15, 25]);
    // Blocks 5, 10, 15 are at/below the proven tip; block 25 is unproven and not counted.
    expect(logOffset).toBe(3);
  });

  it('pages until a short page is returned', async () => {
    const fullPage = Array.from({ length: MAX_LOGS_PER_TAG }, (_, i) => logAt(i + 1));
    const shortPage = [logAt(MAX_LOGS_PER_TAG + 1), logAt(MAX_LOGS_PER_TAG + 2)];
    const { node, calls } = fakeNode([fullPage, shortPage]);
    const { logs, logOffset } = await fetchSipaBroadcastLogs(node, fetchParams());
    expect(logs).toHaveLength(MAX_LOGS_PER_TAG + 2);
    expect(logOffset).toBe(MAX_LOGS_PER_TAG + 2);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('resumes paging at the committed offset instead of re-reading earlier pages', async () => {
    const fullPage = Array.from({ length: MAX_LOGS_PER_TAG }, (_, i) => logAt(i + 1));
    const shortPage = [logAt(MAX_LOGS_PER_TAG + 1), logAt(MAX_LOGS_PER_TAG + 2)];
    const { node, calls } = fakeNode([fullPage, shortPage]);
    const { logs, logOffset } = await fetchSipaBroadcastLogs(
      node,
      fetchParams({ fromBlock: MAX_LOGS_PER_TAG, fromLogOffset: MAX_LOGS_PER_TAG }),
    );
    expect(logs.map(l => l.blockNumber)).toEqual([MAX_LOGS_PER_TAG + 1, MAX_LOGS_PER_TAG + 2]);
    expect(logOffset).toBe(MAX_LOGS_PER_TAG + 2);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(calls).toHaveBeenCalledWith(expect.anything(), 1, undefined);
  });

  it('propagates a reorg error from the reference block guard', async () => {
    const node = {
      getPrivateLogsByTags: jest.fn(() =>
        Promise.reject(new Error('Block not found in the node. This might indicate a reorg has occurred.')),
      ),
    } as unknown as AztecNode;
    await expect(fetchSipaBroadcastLogs(node, fetchParams({ provenBlock: 10 }))).rejects.toThrow(/reorg/);
  });
});
